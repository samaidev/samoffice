#!/usr/bin/env python3
"""SamAI 共享发布器：一次构建 → 三渠道（GitHub Release 之外 + HF + MS）+ catalog 重写。

GitHub Actions 与 wei 构建机共用同一份脚本，保证公开仓 / 私密仓发布行为一致。
依赖：pip install huggingface_hub modelscope（仅上传渠道用到，catalog 回写只用标准库）

环境变量：
    HF_TOKEN   对应产品分摊到的 HF 账号写 token（hf_*）
    MS_TOKEN   对应魔搭账号写 token（ms-*）
    GH_TOKEN   用于把 catalog.json 回写 samaidev/samai-releases（GitHub Contents API）

槽位规则（与 catalog.json channels.*.accounts 一一对应，同一产品恒落同一账号）：
    MS: sha256(id) % 5  -> liuwei168 / ctz168 / luoyunlan168 / zhuqingshui168 / zhubaohua168
    HF: sha256(id) % 3  -> tchbcn / gasschina / mojoz
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import urllib.request
from pathlib import Path


def slot_index(product_id: str, n_accounts: int) -> int:
    return int(hashlib.sha256(product_id.encode()).hexdigest(), 16) % n_accounts


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- 上传渠道

def upload_hf(file_path: Path, path_in_repo: str, repo: str) -> str:
    """上传到 HF dataset 仓，返回 resolve 直链。repo 形如 <account>/<product>-releases。"""
    from huggingface_hub import HfApi

    api = HfApi(token=os.environ["HF_TOKEN"])
    api.create_repo(repo_id=repo, repo_type="dataset", exist_ok=True, private=False)
    api.upload_file(
        path_or_fileobj=str(file_path),
        path_in_repo=path_in_repo,
        repo_id=repo,
        repo_type="dataset",
        commit_message=f"release {path_in_repo}",
    )
    return f"https://huggingface.co/datasets/{repo}/resolve/main/{path_in_repo}"


def upload_ms(file_path: Path, path_in_repo: str, repo: str) -> str:
    """上传到 ModelScope model 仓（tag 作为 revision），返回 /repo?FilePath= 直链。"""
    from modelscope.hub.api import HubApi

    api = HubApi()
    api.login(os.environ["MS_TOKEN"])
    try:
        api.create_model(model_id=repo, visibility=5)  # 5 = 公开
    except Exception:
        pass  # 已存在则忽略
    api.upload_file(
        path_or_fileobj=str(file_path),
        path_in_repo=path_in_repo,
        repo_id=repo,
        repo_type="model",
    )
    # 下载 URL 用 master：modelscope 的 repo 下载接口不解析 tag revision
    # （Revision=v0.8.28 一律 404，只有 master 返回 206），而产物放在
    # 版本化目录 v<version>/ 下，master 不会造成 URL 漂移。
    # tag 仍然创建，方便在模型页按版本浏览。
    try:
        api.create_model_tag(model_id=repo, tag_name=path_in_repo.split("/")[0])
    except Exception:
        pass
    return (
        f"https://modelscope.cn/api/v1/models/{repo}/repo"
        f"?Revision=master&FilePath={path_in_repo}"
    )


# ---------------------------------------------------------------- catalog

def detect_platform(name: str, default: str) -> str | None:
    """从产物文件名识别平台（三平台产物混在同一 dist 时用）。
    同时识别下划线（openbox_windows）与连字符（SamCDP-windows）两种命名。"""
    low = name.lower()
    if low.endswith(".apk"):
        return "android"
    if (low.endswith(".pkg") or "_macos" in low or "_mac" in low
            or "-macos" in low or "-darwin" in low or "-osx" in low):
        return "mac"
    if "_linux" in low or "-linux" in low:
        return "linux"
    if (low.endswith(".exe") or "_windows" in low or "_win" in low
            or "-windows" in low or "-win-" in low or "-win64" in low or "-x64" in low):
        return "win"
    return default


def detect_kind(name: str) -> str:
    """installer = 双击安装（setup.exe / .pkg）；portable = 解包即用。"""
    low = name.lower()
    if low.endswith(".pkg") or low.endswith("setup.exe") \
            or ("setup" in low and low.endswith(".exe")):
        return "installer"
    return "portable"


def _ver_tuple(v: str):
    """'1.4.11' -> (1, 4, 11)；非数字段按 0 处理。"""
    parts = []
    for seg in re.split(r"[.\-+]", v):
        digits = re.findall(r"\d+", seg)
        parts.append(int(digits[0]) if digits else 0)
    return tuple(parts)


def _name_version(name: str) -> str:
    """从产物文件名取版本号，如 SamOffice-setup-0.8.26.exe -> '0.8.26'。"""
    found = re.findall(r"\d+\.\d+\.\d+", name or "")
    return found[-1] if found else ""


def update_catalog(catalog_path: Path, product: str, version: str, platform: str,
                   local: Path, hf_url: str, ms_url: str,
                   gh_release_repo: str | None = None) -> None:
    """把产物写入 catalog：首个 installer 条目为主文件，其余进 extras。"""
    cat = json.loads(catalog_path.read_text(encoding="utf-8"))
    gh_org = cat["channels"]["github"]["org"]
    repo_full = gh_release_repo or f"{gh_org}/{product}"
    v = version.lstrip("v")
    tag = version if version.startswith("v") else f"v{version}"
    urls = {
        "github": f"https://github.com/{repo_full}/releases/download/{tag}/{local.name}",
        "hf": hf_url,
        "ms": ms_url,
    }
    entry = {
        "name": local.name,
        "kind": detect_kind(local.name),
        "sha256": sha256_of(local),
        "size": local.stat().st_size,
        "url": urls,
    }
    for p in cat["products"]:
        if p["id"] == product:
            cur_latest = (p.get("latest") or "").strip()
            if cur_latest and _ver_tuple(v) < _ver_tuple(cur_latest):
                print(f"[publish] WARN: {product} {v} older than catalog latest {cur_latest} — skip downgrade")
                return
            p["latest"] = v
            files = p.setdefault("files", {})
            cur = files.get(platform)
            newer = (not cur_latest or cur is None
                     or _ver_tuple(v) > _ver_tuple(_name_version(cur.get("name", ""))))
            if cur is None:
                files[platform] = entry
            elif newer or (entry["kind"] == "installer" and cur.get("kind") != "installer"):
                # 主文件位让给安装包；新版本的主条目也顶掉旧版本。
                # 旧主条目连同它自己的 extras 平铺降级，避免 extras 嵌套。
                old_extras = cur.pop("extras", [])
                entry.setdefault("extras", []).extend([cur, *old_extras])
                files[platform] = entry
            else:
                cur.setdefault("extras", []).append(entry)
            break
    else:
        raise KeyError(f"product {product} not in catalog")
    # extras 去重：同一个产物只保留第一次出现，且不与主条目重名
    for p in cat["products"]:
        for e in p.get("files", {}).values():
            seen = {e.get("name")}
            keep = []
            for x in e.get("extras", []):
                if x.get("name") in seen:
                    continue
                seen.add(x.get("name"))
                keep.append(x)
            if keep:
                e["extras"] = keep
            else:
                e.pop("extras", None)
    import datetime
    cat["updated"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    catalog_path.write_text(json.dumps(cat, ensure_ascii=False, indent=2), encoding="utf-8")


def push_catalog_to_github(catalog_path: Path, repo: str, branch: str = "main") -> None:
    """经 GitHub Contents API 回写 catalog.json（无需 git/gh CLI，wei 与 Actions 通用）。"""
    token = os.environ["GH_TOKEN"]
    path = "catalog.json"
    api = f"https://api.github.com/repos/{repo}/contents/{path}"
    headers = {"Authorization": f"Bearer {token}",
               "Accept": "application/vnd.github+json", "User-Agent": "samai-ci"}
    # 取现有文件 sha（首次为空则跳过）
    req = urllib.request.Request(f"{api}?ref={branch}", headers=headers)
    file_sha = None
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            file_sha = json.load(r).get("sha")
    except Exception:
        pass
    import time
    for attempt in range(4):
        if attempt:  # 409 = 并发回写冲突，取最新 sha 重试
            time.sleep(3 + attempt * 2)
            file_sha = None
            try:
                req = urllib.request.Request(f"{api}?ref={branch}", headers=headers)
                with urllib.request.urlopen(req, timeout=30) as r:
                    file_sha = json.load(r).get("sha")
            except Exception:
                pass
        content = base64.b64encode(catalog_path.read_bytes()).decode()
        body = {"message": f"catalog: auto update from publish_channels",
                "content": content, "branch": branch}
        if file_sha:
            body["sha"] = file_sha
        req = urllib.request.Request(api, method="PUT", headers=headers,
                                     data=json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                print(f"[catalog] pushed to {repo} ({r.status})")
                return
        except urllib.error.HTTPError as e:
            if e.code == 409 and attempt < 3:
                print(f"[catalog] 409 conflict, retry {attempt + 1}/3")
                continue
            raise


# ---------------------------------------------------------------- 主流程

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dist", required=True, help="产物目录")
    ap.add_argument("--product", required=True)
    ap.add_argument("--version", required=True, help="tag 形式 vX.Y.Z 或纯版本号")
    ap.add_argument("--repo", required=True, help="源码仓 owner/name")
    ap.add_argument("--gh-release-repo", default=None,
                    help="GitHub Release 所在仓（*_r 产物仓模式；默认 owner/<product>）")
    ap.add_argument("--catalog", default="catalog.json")
    ap.add_argument("--glob", default=None,
                    help="产物文件名过滤（默认 {product}_<v>*，命名不同的产品如 OpenBox-* 用它指定）")
    ap.add_argument("--platform", default=os.environ.get("SAMAI_PLATFORM", "win"))
    ap.add_argument("--account-hf", default=None, help="覆盖 HF 账号名（默认按 slot 分摊）")
    ap.add_argument("--account-ms", default=None, help="覆盖魔搭账号名")
    ap.add_argument("--skip-catalog-push", action="store_true",
                    help="只改本地 catalog.json，不回写 GitHub（wei 无外网令牌时用）")
    args = ap.parse_args()

    dist = Path(args.dist)
    catalog_path = Path(args.catalog)
    cat0 = json.loads(catalog_path.read_text(encoding="utf-8"))
    ms_accounts = cat0["channels"]["ms"]["accounts"]
    hf_accounts = cat0["channels"]["hf"]["accounts"]
    ms_account = args.account_ms or ms_accounts[slot_index(args.product, len(ms_accounts))]
    hf_account = args.account_hf or hf_accounts[slot_index(args.product, len(hf_accounts))]
    print(f"[publish] slot: ms={ms_account} hf={hf_account}")

    v = args.version.lstrip("v")
    # 旧 tag 重推保护：版本早于 catalog 最新版时整体跳过（不上传、不回写）
    cur_latest = next((p.get("latest") for p in cat0["products"] if p["id"] == args.product), None)
    if cur_latest and _ver_tuple(v) < _ver_tuple(str(cur_latest)):
        print(f"[publish] SKIP: {args.product} {v} older than catalog latest {cur_latest} "
              f"(stale tag re-push; nothing uploaded, catalog untouched)")
        return 0
    pattern = args.glob or f"{args.product}_{v}*"
    low_prefix = pattern.replace("*", "").lower()
    targets = sorted(p for p in dist.iterdir() if p.name.lower().startswith(low_prefix))
    if not targets:
        print(f"[publish] no artifacts matching {pattern} in {dist}")
        return 1

    hf_repo = f"{hf_account}/{args.product}-releases"
    ms_repo = f"{ms_account}/{args.product}-releases"
    version_dir = f"v{v}"

    for f in targets:
        if f.name.endswith(".sha256"):
            continue  # 校验文件随产物一起上传，但不写入 catalog
        rel = f"{version_dir}/{f.name}"
        hf_url = ms_url = ""
        if os.environ.get("HF_TOKEN"):
            hf_url = upload_hf(f, rel, hf_repo)
            print(f"[publish] HF ok: {hf_url}")
        if os.environ.get("MS_TOKEN"):
            ms_url = upload_ms(f, rel, ms_repo)
            print(f"[publish] MS ok: {ms_url}")
        plat = detect_platform(f.name, args.platform)
        if plat:
            update_catalog(catalog_path, args.product, args.version,
                           plat, f, hf_url, ms_url, args.gh_release_repo)
            print(f"[publish] catalog updated: {args.product}/{plat} <- {f.name}")

    # catalog.json 本身也推到本产品的 MS/HF 仓，保证任一渠道可引导
    if os.environ.get("HF_TOKEN"):
        upload_hf(catalog_path, "catalog.json", hf_repo)
    if os.environ.get("MS_TOKEN"):
        upload_ms(catalog_path, "catalog.json", ms_repo)

    # 回写统一 catalog 仓（GitHub Contents API）
    catalog_repo = cat0["channels"]["github"]["catalog_repo"]
    if not args.skip_catalog_push and os.environ.get("GH_TOKEN") and catalog_repo:
        push_catalog_to_github(catalog_path, catalog_repo)

    # 固定基础设施仓（catalog 三渠道副本）：HF=tchbcn / MS=luoyunlan168
    infra_hf = cat0["channels"]["hf"].get("catalog_repo")
    infra_ms = cat0["channels"]["ms"].get("catalog_repo")
    # 基建仓 catalog 副本为冗余备份：产品账号通常无基建仓写权限，失败仅告警
    if not args.skip_catalog_push and os.environ.get("HF_TOKEN") and infra_hf:
        try:
            upload_hf(catalog_path, "catalog.json", infra_hf)
            print(f"[publish] catalog -> HF {infra_hf}")
        except Exception as e:
            print(f"[publish] WARN: infra HF copy skipped ({str(e)[:120]})")
    if not args.skip_catalog_push and os.environ.get("MS_TOKEN") and infra_ms:
        try:
            upload_ms(catalog_path, "catalog.json", infra_ms)
            print(f"[publish] catalog -> MS {infra_ms}")
        except Exception as e:
            print(f"[publish] WARN: infra MS copy skipped ({str(e)[:120]})")

    print("[publish] done")
    return 0


if __name__ == "__main__":
    sys.exit(main())

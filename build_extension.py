#!/usr/bin/env python3
"""Build script for the Via A Proxy browser extension.

Fixes the packaging flow that used to be ad-hoc shell one-liners:
  1. optional version bump  (--set-version X.Y.Z, written into manifest.json)
  2. JS syntax gate         (node --check on background.js / popup.js)
  3. packaging              (zip for Chrome/Edge, xpi for Firefox, incl. icon.png)
  4. content verification   (version consistency + regression-sensitive strings)

Usage:
  python build_extension.py                    # build with current version
  python build_extension.py --set-version 1.9.0
"""

import argparse
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "proxy_extension"
FILES = ["manifest.json", "background.js", "popup.html", "popup.js", "icon.png"]

# Regression-sensitive markers: if any of these disappear, a known bug fix
# (v1.6.3 ... v1.8.0) has been reverted or mangled.
CHECKS = [
    ("background.js", "const PROXY = { scheme: \"socks5\", host: \"127.0.0.1\", port: 10800 };",
     "PROXY config (no proxyDNS)"),
    ("background.js", "await storageSet({ enabled: next });",
     "v1.6.5 toggle state consistency"),
    ("background.js", "PREFLIGHT_TIMEOUT", "v1.8.0 preflight before enabling"),
    ("background.js", "emergency_off", "v1.8.0 emergency escape hatch"),
    ("background.js", "lastOkAt", "v1.8.0 honest freshness timestamp"),
    ("popup.js", 'level === "controlled_by_this_extension") return null;',
     "v1.6.4 levelHint value 1"),
    ("popup.js", 'level === "controlled_by_this_extension") return null;',
     "v1.6.4 levelHint value 2"),
    ("popup.js", "if (refreshing) return;", "v1.6.5 refresh lock"),
    ("popup.js", "autoDeviceName", "v1.7.1 auto device name"),
    ("popup.js", "proxyOk === false", "v1.8.0 proxy-overwritten rendering"),
    ("popup.html", 'id="panic"', "v1.8.0 emergency button"),
    ("popup.html", "每 15 秒", "v1.7.0 correct poll copy"),
]


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set-version", help="write this version into manifest.json first")
    args = ap.parse_args()

    manifest_path = SRC / "manifest.json"
    if args.set_version:
        if not re.fullmatch(r"\d+\.\d+\.\d+", args.set_version):
            print(f"ERROR: bad version {args.set_version!r} (want X.Y.Z)")
            return 1
        m = json.loads(read(manifest_path))
        m["version"] = args.set_version
        manifest_path.write_text(
            json.dumps(m, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"version set to {args.set_version}")

    manifest = json.loads(read(manifest_path))
    version = manifest["version"]
    print(f"building extension v{version}")

    # 1) files exist
    for f in FILES:
        if not (SRC / f).exists():
            print(f"ERROR: missing {f}")
            return 1

    # 2) syntax gate
    for f in ("background.js", "popup.js"):
        r = subprocess.run(["node", "--check", str(SRC / f)],
                           capture_output=True, text=True)
        if r.returncode != 0:
            print(f"ERROR: syntax in {f}:\n{r.stderr}")
            return 1
        print(f"node --check {f}: ok")

    # 2b) A-side dashboard inline JS gate.
    # dual_proxy.py embeds JS inside a plain triple-quoted Python string; an
    # unescaped "\n" there silently becomes a real newline and breaks the whole
    # <script>. Extract the generated script and run node --check on it so this
    # class of bug is caught at build time instead of showing a frozen panel.
    dp_path = ROOT / "dual_proxy.py"
    if dp_path.exists():
        try:
            spec = importlib.util.spec_from_file_location("dual_proxy_build", dp_path)
            dp = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(dp)
            html = dp._dashboard_html()
            m = re.search(r"<script>(.*?)</script>", html, re.S)
            if not m:
                print("ERROR: no <script> in dashboard HTML")
                return 1
            with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8",
                                             delete=False) as tf:
                tf.write(m.group(1))
                tmp_js = tf.name
            try:
                r = subprocess.run(["node", "--check", tmp_js],
                                   capture_output=True, text=True)
                if r.returncode != 0:
                    print(f"ERROR: dashboard inline JS syntax:\n{r.stderr}")
                    return 1
                print("node --check dashboard inline JS: ok")
            finally:
                Path(tmp_js).unlink(missing_ok=True)
        except Exception as exc:
            print(f"ERROR: dashboard JS gate failed: {exc!r}")
            return 1

    # 3) regression-sensitive markers
    ok = True
    for fname, needle, why in CHECKS:
        if needle in read(SRC / fname):
            print(f"  ok  {why}")
        else:
            print(f"  FAIL  {why}  (marker missing in {fname}: {needle[:60]!r})")
            ok = False
    if not ok:
        return 1

    # 4) package
    for ext in ("zip", "xpi"):
        out = ROOT / f"proxy_extension.{ext}"
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            for f in FILES:
                z.write(SRC / f, f)
        print(f"packed: {out.name}  {out.stat().st_size} bytes")

    # 5) verify the zip actually carries the built version
    with zipfile.ZipFile(ROOT / "proxy_extension.zip") as z:
        inner = json.loads(z.read("manifest.json").decode("utf-8"))
        if inner["version"] != version:
            print("ERROR: zip manifest version mismatch")
            return 1
        print(f"zip manifest version: {inner['version']} (matches)")

    print(f"\nbuild OK: v{version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

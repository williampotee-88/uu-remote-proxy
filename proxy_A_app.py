#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
proxy_A_app.py - A 机代理的「无窗口」外壳（用于打包成 exe）

双击 exe 后，后台启动 dual_proxy 代理服务，并自动用默认浏览器打开
状态面板（http://127.0.0.1:10801/）。面板上带「停止代理」按钮，点一下即关闭程序。
不依赖 tkinter，可在任意 Windows 上打包运行。

端口可配置（优先级：命令行 > 同目录 proxyA_config.json > 默认值）：
    proxyA.exe --port 10800 --web-port 10801
    proxyA_config.json: {"port":10800, "web_port":10801, "host":"127.0.0.1"}

运行：
    python proxy_A_app.py
打包：
    pyinstaller --onefile --noconsole --name proxyA proxy_A_app.py
"""

import argparse
import asyncio
import json
import os
import socket
import sys
import threading
import time
import webbrowser

import dual_proxy

BASE_DIR = os.path.dirname(os.path.abspath(
    sys.executable if getattr(sys, "frozen", False) else __file__))
CONFIG_PATH = os.path.join(BASE_DIR, "proxyA_config.json")
ERROR_PATH = os.path.join(BASE_DIR, "proxyA_error.txt")

DEFAULT_PORT = 10800
DEFAULT_WEBPORT = 10801


def _load_config():
    """读取同目录配置文件（若存在），失败则忽略。"""
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def build_args(argv=None):
    """命令行 > 配置文件 > 默认值。"""
    cfg = _load_config()
    p = argparse.ArgumentParser(description="A 机双协议代理（SOCKS5 + HTTP）")
    p.add_argument("--host", default=cfg.get("host", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(cfg.get("port", DEFAULT_PORT)))
    p.add_argument("--web-port", type=int, default=int(cfg.get("web_port", DEFAULT_WEBPORT)))
    p.add_argument("--no-panel", action="store_true", help="不打开状态面板")
    p.add_argument("-v", "--verbose", action="store_true")
    ns = p.parse_args(argv)
    if ns.no_panel:
        ns.web_port = 0
    return ns


def open_browser_when_ready(web_port):
    """等服务真正监听后再打开面板，替代固定 sleep（慢机器不再看到连接失败）。"""
    if not web_port:
        return
    deadline = time.time() + 20
    while time.time() < deadline:
        try:
            s = socket.create_connection(("127.0.0.1", web_port), timeout=0.5)
            s.close()
            break
        except OSError:
            time.sleep(0.3)
    else:
        return   # 面板未启动成功，不打开浏览器
    try:
        webbrowser.open("http://127.0.0.1:%d/" % web_port)
    except Exception:
        pass


def _write_error(msg):
    """--noconsole 下无窗口可显示错误，落盘供排查。"""
    try:
        with open(ERROR_PATH, "w", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + "\n" + msg + "\n")
    except Exception:
        pass


def main(argv=None):
    args = build_args(argv)
    dual_proxy.setup_logging(verbose=args.verbose)
    threading.Thread(target=open_browser_when_ready,
                     args=(args.web_port,), daemon=True).start()
    try:
        asyncio.run(dual_proxy.main(args))
    except (OSError, RuntimeError) as exc:
        msg = "代理启动失败：%s" % exc
        dual_proxy.log.error(msg)
        _write_error(msg)
        print(msg, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()

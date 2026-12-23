#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""A 端 dual_proxy.py 加固项的单元测试（纯标准库 unittest）。

覆盖：端口预检、DNS LRU 缓存与超时、HTTP 应答构造、状态持久化、
终端清理、出口探测数据结构、magic 主机判定。

Usage: python -m unittest tests.test_dual_proxy -v
"""

import asyncio
import os
import socket
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import dual_proxy as dp


class TestPortAvailable(unittest.TestCase):
    def test_free_port(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        free = s.getsockname()[1]
        s.close()
        ok, why = dp._port_available("127.0.0.1", free)
        self.assertTrue(ok, "空闲端口应可用: %s" % why)

    def test_occupied_port(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        s.listen(1)
        used = s.getsockname()[1]
        try:
            ok, why = dp._port_available("127.0.0.1", used)
            self.assertFalse(ok, "占用端口应检测为不可用")
            self.assertTrue(why)
        finally:
            s.close()


class TestHttpReply(unittest.TestCase):
    def test_status_and_length(self):
        body = b'{"ok":true}'
        raw = dp._http_reply(body, ctype=b"application/json")
        self.assertTrue(raw.startswith(b"HTTP/1.1 200 OK\r\n"))
        self.assertIn(b"Content-Length: %d\r\n" % len(body), raw)
        self.assertIn(b"Access-Control-Allow-Origin: *", raw)
        self.assertTrue(raw.endswith(b"\r\n\r\n" + body))

    def test_404(self):
        raw = dp._http_reply(b"nope", status=b"404 Not Found")
        self.assertTrue(raw.startswith(b"HTTP/1.1 404 Not Found"))

    def test_bad_gateway_is_html_zh(self):
        self.assertIn("无法连接目标".encode("utf-8"), dp._BAD_GATEWAY_HTML)


class TestIpLiteral(unittest.TestCase):
    def test_v4(self):
        self.assertTrue(dp._is_ip_literal("1.2.3.4"))
        self.assertFalse(dp._is_ip_literal("example.com"))

    def test_v6(self):
        self.assertTrue(dp._is_ip_literal("::1"))
        self.assertTrue(dp._is_ip_literal("[2001:db8::1]"))

    def test_magic(self):
        self.assertTrue(dp._is_magic("240.0.0.1"))
        self.assertTrue(dp._is_magic("A-STATUS.PROXY."))
        self.assertFalse(dp._is_magic("www.baidu.com"))


class TestStatePersistence(unittest.TestCase):
    def test_save_load_roundtrip(self):
        original = dp.STATE_PATH
        with tempfile.TemporaryDirectory() as d:
            dp.STATE_PATH = os.path.join(d, "state.json")
            dp.STATS["total"] = 123
            dp.TRAFFIC["up"] = 456
            dp.TRAFFIC["down"] = 789
            dp._save_state()
            dp.STATS["total"] = 0
            dp.TRAFFIC["up"] = dp.TRAFFIC["down"] = 0
            dp._load_state()
            self.assertEqual(dp.STATS["total"], 123)
            self.assertEqual(dp.TRAFFIC["up"], 456)
            self.assertEqual(dp.TRAFFIC["down"], 789)
        dp.STATE_PATH = original


class TestClientPrune(unittest.TestCase):
    def test_prunes_stale_keeps_fresh(self):
        original = dict(dp.CLIENTS)
        try:
            now = time.time()
            dp.CLIENTS.clear()
            dp.CLIENTS["stale"] = {"last": now - dp.CLIENT_TTL * 20, "first": 0, "beats": 1}
            dp.CLIENTS["fresh"] = {"last": now, "first": now, "beats": 1}
            dp._prune_clients()
            self.assertNotIn("stale", dp.CLIENTS)
            self.assertIn("fresh", dp.CLIENTS)
        finally:
            dp.CLIENTS.clear()
            dp.CLIENTS.update(original)


class TestDnsCache(unittest.TestCase):
    def test_open_remote_uses_cache(self):
        # 缓存命中时不再调用 getaddrinfo
        host = "cached.example.test"
        dp._DNS_CACHE[host] = ("127.0.0.1", time.time() + 100)
        calls = []

        async def fake_open(addr, port):
            calls.append((addr, port))
            return object(), object()

        async def run():
            with patch.object(dp.asyncio, "open_connection", side_effect=fake_open):
                with patch("asyncio.base_events.BaseEventLoop.getaddrinfo",
                           side_effect=AssertionError("不应解析")):
                    # wait_for 需要一个真实事件循环，open_connection 被 mock 为立即返回
                    await dp._open_remote(host, 80)

        asyncio.run(run())
        self.assertEqual(calls, [("127.0.0.1", 80)])
        dp._DNS_CACHE.pop(host, None)

    def test_connect_timeout_constant(self):
        self.assertEqual(dp.CONNECT_TIMEOUT, 10)


class TestStatusShape(unittest.TestCase):
    def test_status_contains_outbound_and_traffic(self):
        dp.STATS["start_time"] = time.time()
        d = dp._status_json()
        for k in ("running", "host", "total", "traffic_up", "traffic_down",
                  "traffic_total", "clients", "clients_online", "magic_ip",
                  "outbound_ok", "outbound_ms", "outbound_error"):
            self.assertIn(k, d, "状态应含字段: %s" % k)


class TestDashboardJs(unittest.TestCase):
    """回归测试：面板内嵌 JS 必须无语法错误，否则整个脚本崩溃、
    出口连通等指标永远停在初始 HTML 文案（曾因 join("\\n") 被 Python
    转义为真实换行导致全脚本失效）。"""

    def _script(self):
        import re
        html = dp._dashboard_html()
        m = re.search(r"<script>(.*?)</script>", html, re.S)
        self.assertIsNotNone(m, "面板应含 <script> 块")
        return m.group(1)

    def test_join_newline_is_escaped(self):
        # 关键回归点：修复前 join("\n") 被 Python 解释成真实换行，
        # 生成非法 JS 导致整个 <script> 崩溃。修复后必须保留字面 backslash-n。
        js = self._script()
        idx = js.find("lines.join(")
        self.assertGreater(idx, -1, "应找到 loadLog 中的 lines.join")
        segment = js[idx:idx + 40]
        # 参数段（到第一个右括号）里必须是字面 \n，不能含真实换行
        arg = segment.split(")", 1)[0]
        self.assertIn(r'\n', arg, "join 的换行参数必须是字面 backslash-n")
        self.assertNotIn("\n", arg, "join 参数内不能出现真实换行符")

    def test_outbound_render_branches_present(self):
        js = self._script()
        self.assertIn("outbound_ok===true", js)
        self.assertIn("outbound_ok===false", js)
        self.assertIn('!("outbound_ok" in d)', js)
        html = dp._dashboard_html()
        self.assertIn('id="outbound"', html)


if __name__ == "__main__":
    unittest.main(verbosity=2)

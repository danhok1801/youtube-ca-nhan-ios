from __future__ import annotations

import asyncio
import hashlib
import httpx
import server


async def run_tests() -> None:
    orig_pin = server.APP_PIN
    orig_tok = server.APP_PIN_TOKEN
    orig_fetch = server._fetch_watch_data
    try:
        # 1. PIN unlock no-token-in-JSON, PIN query rejected, PIN throttle 429
        server.APP_PIN = "2468"
        server.APP_PIN_TOKEN = hashlib.sha256(b"yt-pin:2468").hexdigest()
        server._pin_failures.clear()

        transport = httpx.ASGITransport(app=server.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            r_ok = await c.post("/api/pin/unlock", json={"pin": "2468"})
            assert r_ok.status_code == 200
            assert r_ok.json() == {"ok": True}, f"Unexpected unlock body: {r_ok.json()}"
            assert "yt_pin=" in r_ok.headers.get("set-cookie", "")

            c.cookies.clear()
            r_q = await c.get(f"/api/profile?pin={server.APP_PIN_TOKEN}")
            assert r_q.status_code == 401, f"Query token should be rejected, got {r_q.status_code}"

            codes = [
                (await c.post("/api/pin/unlock", json={"pin": "0000"})).status_code
                for _ in range(6)
            ]
            assert codes[:5] == [403] * 5 and codes[5] == 429, f"PIN throttle failed: {codes}"

            # 2. CORS foreign origin, malformed profile JSON, /api/* 404
            server.APP_PIN = ""
            server.APP_PIN_TOKEN = ""
            r_cors = await c.options(
                "/api/profile",
                headers={"Origin": "https://evil.example.com", "Access-Control-Request-Method": "POST"},
            )
            assert r_cors.headers.get("access-control-allow-origin", "") == ""

            r_mal = await c.post(
                "/api/profile", content=b"{bad json", headers={"Content-Type": "application/json"}
            )
            assert r_mal.status_code == 400

            r_404 = await c.get("/api/watch/..%2F..%2Fdata%2Fprofile.json")
            assert r_404.status_code == 404

        # 3. Concurrent /api/watch cancellation (both caller 1 and caller 2)
        async def slow_fetch(vid: str) -> dict:
            await asyncio.sleep(0.15)
            return {"id": vid, "title": "OK"}

        server._fetch_watch_data = slow_fetch
        server._watch_inflight.clear()

        # Case A: caller 2 cancels -> caller 1 still succeeds
        t1 = asyncio.create_task(server.api_watch("abcdefghijk"))
        await asyncio.sleep(0.02)
        t2 = asyncio.create_task(server.api_watch("abcdefghijk"))
        await asyncio.sleep(0.02)
        t2.cancel()
        try:
            await t2
        except asyncio.CancelledError:
            pass
        assert (await t1)["id"] == "abcdefghijk"

        # Case B: caller 1 cancels -> caller 2 still succeeds (no hang)
        t3 = asyncio.create_task(server.api_watch("12345678901"))
        await asyncio.sleep(0.02)
        t4 = asyncio.create_task(server.api_watch("12345678901"))
        await asyncio.sleep(0.02)
        t3.cancel()
        try:
            await t3
        except asyncio.CancelledError:
            pass
        assert (await asyncio.wait_for(t4, timeout=1.0))["id"] == "12345678901"

        print("ALL_SECURITY_AND_CANCEL_REGRESSION_TESTS_PASSED")
    finally:
        server.APP_PIN = orig_pin
        server.APP_PIN_TOKEN = orig_tok
        server._fetch_watch_data = orig_fetch
        server._pin_failures.clear()
        server._watch_inflight.clear()


if __name__ == "__main__":
    asyncio.run(run_tests())

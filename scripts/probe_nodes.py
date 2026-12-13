"""Probe the proxy nodes and report which ones answer.

Read-only against the local clash controller: it asks each node for its
delay to a well-known URL and prints the ones that answer. Nothing is
switched here; that is a separate, deliberate step.
"""

from __future__ import annotations

import json
import subprocess
import urllib.parse

SOCKET = "/run/clash-verge-service/users/1000/verge-mihomo.sock"
TEST_URL = "https://www.gstatic.com/generate_204"
#: Node names that are information rather than a node.
NOISE = ("剩余", "到期", "官网", "重置", "过期", "流量")


def _get(path: str) -> dict:
    out = subprocess.run(
        ["curl", "-s", "--unix-socket", SOCKET, f"http://localhost{path}"],
        capture_output=True,
        text=True,
        timeout=20,
    ).stdout
    return json.loads(out) if out.strip() else {}


def _delay(name: str) -> int | None:
    encoded = urllib.parse.quote(name, safe="")
    out = subprocess.run(
        [
            "curl",
            "-s",
            "--unix-socket",
            SOCKET,
            f"http://localhost/proxies/{encoded}/delay"
            f"?timeout=5000&url={urllib.parse.quote(TEST_URL, safe='')}",
        ],
        capture_output=True,
        text=True,
        timeout=25,
    ).stdout.strip()
    try:
        payload = json.loads(out)
    except json.JSONDecodeError:
        return None
    value = payload.get("delay")
    return int(value) if isinstance(value, int) else None


def main() -> int:
    proxies = _get("/proxies").get("proxies", {})
    candidates = [
        name
        for name, spec in proxies.items()
        if spec.get("type") in {"Vless", "Trojan", "Shadowsocks", "Vmess", "Hysteria2", "Socks5"}
        and not any(noise in name for noise in NOISE)
    ]
    print(f"{len(candidates)} candidate node(s)")
    working: list[tuple[str, int]] = []
    for name in candidates:
        delay = _delay(name)
        if delay is None:
            continue
        working.append((name, delay))
        print(f"  {name:36} {delay:>6} ms")
    working.sort(key=lambda item: item[1])
    if working:
        print(f"\nfastest: {working[0][0]} at {working[0][1]} ms")
    else:
        print("\nno node answered")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

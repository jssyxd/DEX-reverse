"""Render the analysed wallets as one self-contained HTML dashboard.

The pipeline already writes a JSON bundle per wallet and the numbers in it
are the single source of truth. A parallel React workbench reimplements the
feature engine and drifts from it, so this module renders the bundles the
Python engine writes instead: one file, one set of numbers, openable from
disk with no network and no build step.
"""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from typing import Any

_EM_DASH = "—"

_LABEL_CLASS = {
    "bot": "bot",
    "human": "human",
    "hybrid": "hybrid",
    "insufficient_data": "insufficient_data",
}


def _blank(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, float) and value != value:
        return True
    return value == ""


def _fmt_money(value: Any) -> str:
    if _blank(value):
        return _EM_DASH
    return f"{float(value):,.2f}"


def _fmt_count(value: Any) -> str:
    if _blank(value):
        return _EM_DASH
    return f"{int(float(value)):,}"


def _fmt_pct(value: Any) -> str:
    if _blank(value):
        return _EM_DASH
    return f"{float(value) * 100:.1f}%"


def _fmt_hours(value: Any) -> str:
    if _blank(value):
        return _EM_DASH
    return f"{float(value):.1f} h"


def _fmt_score(value: Any) -> str:
    if _blank(value):
        return _EM_DASH
    return f"{float(value):.0f}"


def _sanitize(value: Any) -> Any:
    """Turn NaN and infinities into null so the inline JSON stays parseable."""
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return value
    if isinstance(value, dict):
        return {key: _sanitize(val) for key, val in value.items()}
    if isinstance(value, list):
        return [_sanitize(val) for val in value]
    return value


def _count(bundle: dict[str, Any], key: str) -> Any:
    if key in bundle and bundle[key] is not None:
        return bundle[key]
    features = bundle.get("features") or {}
    return features.get(key)


def _has_field(bundles: list[dict[str, Any]], key: str) -> bool:
    for bundle in bundles:
        if key in bundle and bundle[key] is not None:
            return True
        features = bundle.get("features") or {}
        if features.get(key) is not None:
            return True
    return False


def _header(bundles: list[dict[str, Any]]) -> str:
    counts = {"bot": 0, "human": 0, "hybrid": 0}
    for bundle in bundles:
        label = (bundle.get("verdict") or {}).get("label")
        if label in counts:
            counts[label] += 1
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")
    meta = (
        f"{len(bundles)} wallets · {counts['bot']} bots · {counts['human']} humans · "
        f"{counts['hybrid']} hybrids · generated {now} UTC"
    )
    return (
        '<header><h1>birdEye wallets</h1>'
        f'<div class="meta">{escape(meta)}</div>'
        "</header>"
    )


def _thead(has_orders: bool, has_freq: bool) -> str:
    columns: list[tuple[str, str, str]] = [
        ("address", "Address", "text"),
        ("label", "Verdict", "text"),
        ("bot_score", "Bot", "num"),
        ("human_score", "Human", "num"),
        ("confidence", "Confidence", "num"),
        ("archetype", "Archetype", "text"),
        ("trades", "Trades", "num"),
        ("fills", "Fills", "num"),
    ]
    if has_orders:
        columns.append(("orders", "Orders", "num"))
    columns.append(("win_rate", "Win rate", "num"))
    columns.append(("net_pnl", "Net PnL", "num"))
    columns.append(("median_hold", "Median hold", "num"))
    if has_freq:
        columns.append(("freq_tier", "Freq tier", "text"))
    cells = "".join(
        f'<th data-key="{key}" class="{cls}">{label}</th>'
        for key, label, cls in columns
    )
    return f"<thead><tr>{cells}</tr></thead>"


def _row(bundle: dict[str, Any], index: int, has_orders: bool, has_freq: bool) -> str:
    address = str(bundle.get("address", ""))
    verdict = bundle.get("verdict") or {}
    features = bundle.get("features") or {}
    label = str(verdict.get("label", ""))
    archetype = str(verdict.get("archetype", ""))
    search = escape(" ".join((address, archetype, label)).lower())

    cells = [
        f'<td class="text">{escape(address)}</td>',
        f'<td class="text"><span class="badge badge-{_LABEL_CLASS.get(label, "unknown")}">'
        f"{escape(label)}</span></td>",
        f'<td class="num">{_fmt_score(verdict.get("bot_score"))}</td>',
        f'<td class="num">{_fmt_score(verdict.get("human_score"))}</td>',
        f'<td class="num">{_fmt_pct(verdict.get("confidence"))}</td>',
        f'<td class="text">{escape(archetype)}</td>',
        f'<td class="num">{_fmt_count(_count(bundle, "n_trades"))}</td>',
        f'<td class="num">{_fmt_count(_count(bundle, "n_fills"))}</td>',
    ]
    if has_orders:
        cells.append(f'<td class="num">{_fmt_count(_count(bundle, "n_orders"))}</td>')
    cells.append(f'<td class="num">{_fmt_pct(features.get("win_rate"))}</td>')
    cells.append(f'<td class="num">{_fmt_money(features.get("net_pnl"))}</td>')
    cells.append(f'<td class="num">{_fmt_hours(features.get("median_hold_hours"))}</td>')
    if has_freq:
        cells.append(f'<td class="text">{escape(str(features.get("freq_tier") or ""))}</td>')

    return f'<tr data-index="{index}" data-search="{search}">' + "".join(cells) + "</tr>"


def _bundle_script(bundle: dict[str, Any]) -> str:
    text = json.dumps(_sanitize(bundle), ensure_ascii=False, separators=(",", ":"))
    text = text.replace("<", "\\u003c")
    return '<script type="application/json" class="bundle">' + text + "</script>"


def _render(bundles: list[dict[str, Any]]) -> str:
    has_orders = _has_field(bundles, "n_orders")
    has_freq = _has_field(bundles, "freq_tier")
    rows = "".join(_row(bundle, i, has_orders, has_freq) for i, bundle in enumerate(bundles))
    scripts = "".join(_bundle_script(bundle) for bundle in bundles)
    return (
        "<!doctype html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        "<title>birdEye wallets</title>\n"
        "<style>\n" + _CSS + "\n</style>\n"
        "</head>\n"
        "<body>\n"
        + _header(bundles)
        + "<main>\n"
        + '<div class="filter"><input id="filter" type="search" '
        'placeholder="Filter by address, archetype or verdict" aria-label="Filter wallets"></div>\n'
        + '<div class="table-wrap">\n<table id="summary">\n'
        + _thead(has_orders, has_freq)
        + "<tbody>\n" + rows + "\n</tbody>\n</table>\n</div>\n"
        + '<section id="detail" class="detail" hidden>\n'
        + '<button id="detail-close" class="close" aria-label="Close">×</button>\n'
        + '<div id="detail-body"></div>\n'
        + "</section>\n"
        + "</main>\n"
        + scripts
        + "<script>\n" + _JS + "\n</script>\n"
        + "</body>\n</html>\n"
    )


def render_dashboard(bundle_paths: Sequence[Path], out_path: Path) -> Path:
    bundles = [json.loads(Path(path).read_text(encoding="utf-8")) for path in bundle_paths]
    html = _render(bundles)
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(html, encoding="utf-8")
    return out_path


_CSS = """
:root {
  --bg: #ffffff;
  --fg: #111827;
  --muted: #6b7280;
  --border: #e5e7eb;
  --accent: #2563eb;
  --row-hover: #f3f4f6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f172a;
    --fg: #e5e7eb;
    --muted: #94a3b8;
    --border: #334155;
    --accent: #60a5fa;
    --row-hover: #1e293b;
  }
}
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
header { padding: 20px 24px 0; }
header h1 { margin: 0 0 4px; font-size: 1.4rem; }
header .meta { color: var(--muted); font-size: 0.9rem; }
main { max-width: 1180px; margin: 0 auto; padding: 12px 24px 40px; }
.filter { margin: 14px 0; }
.filter input { width: 100%; max-width: 440px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg); font-size: 0.9rem; }
.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
table { border-collapse: collapse; width: 100%; font-size: 0.84rem; }
th, td { padding: 8px 12px; text-align: right; white-space: nowrap; }
th { border-bottom: 2px solid var(--border); cursor: pointer; user-select: none; }
th:hover { color: var(--accent); }
th.text, td.text { text-align: left; }
td { border-bottom: 1px solid var(--border); }
.num { font-variant-numeric: tabular-nums; }
tbody tr { cursor: pointer; }
tbody tr:hover { background: var(--row-hover); }
tbody tr.selected { background: var(--row-hover); box-shadow: inset 0 0 0 2px var(--accent); }
.sorted-asc::after { content: " ▲"; }
.sorted-desc::after { content: " ▼"; }
.badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; color: #111827; }
.badge-bot { background: #fcd34d; }
.badge-human { background: #86efac; }
.badge-hybrid { background: #93c5fd; }
.badge-insufficient_data { background: #d1d5db; }
.badge-unknown { background: #e5e7eb; }
.detail { margin-top: 20px; border: 1px solid var(--border); border-radius: 8px; padding: 16px 20px; }
.detail h2 { margin: 0 0 6px; font-size: 1.1rem; word-break: break-all; }
.detail h3 { margin: 18px 0 6px; font-size: 0.95rem; }
.detail ul { margin: 0; padding-left: 20px; }
.detail li { margin: 2px 0; }
.detail dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 24px; margin: 0; }
.detail dt { color: var(--muted); }
.detail dd { margin: 0; text-align: right; }
.detail .verdict-line { color: var(--muted); margin: 4px 0 0; }
.detail .trades { max-height: 340px; overflow-y: auto; }
.close { float: right; background: none; border: none; font-size: 1.5rem; line-height: 1; cursor: pointer; color: var(--muted); }
"""

_JS = """
(function () {
  "use strict";

  var bundles = [];
  Array.prototype.forEach.call(
    document.querySelectorAll('script[type="application/json"].bundle'),
    function (el) { bundles.push(JSON.parse(el.textContent)); }
  );

  var table = document.getElementById("summary");
  var tbody = table.getElementsByTagName("tbody")[0];
  var headers = Array.prototype.slice.call(table.querySelectorAll("th[data-key]"));
  var rows = Array.prototype.slice.call(tbody.getElementsByTagName("tr"));
  var detail = document.getElementById("detail");
  var detailBody = document.getElementById("detail-body");
  var filter = document.getElementById("filter");
  var closeBtn = document.getElementById("detail-close");

  var TEXT_KEYS = { address: 1, label: 1, archetype: 1, freq_tier: 1 };
  var sortKey = null;
  var sortDir = 1;

  function isBlank(v) {
    return v === null || v === undefined ||
      (typeof v === "number" && !isFinite(v)) || v === "";
  }

  function num(v) {
    if (isBlank(v)) { return -Infinity; }
    var n = Number(v);
    return isFinite(n) ? n : -Infinity;
  }

  function text(v) {
    return isBlank(v) ? "" : String(v).toLowerCase();
  }

  function valueFor(bundle, key) {
    var f = bundle.features || {};
    var v = bundle.verdict || {};
    switch (key) {
      case "address": return bundle.address;
      case "label": return v.label;
      case "bot_score": return v.bot_score;
      case "human_score": return v.human_score;
      case "confidence": return v.confidence;
      case "archetype": return v.archetype;
      case "trades": return bundle.n_trades == null ? f.n_trades : bundle.n_trades;
      case "fills": return bundle.n_fills == null ? f.n_fills : bundle.n_fills;
      case "orders": return f.n_orders;
      case "win_rate": return f.win_rate;
      case "net_pnl": return f.net_pnl;
      case "median_hold": return f.median_hold_hours;
      case "freq_tier": return f.freq_tier;
    }
    return undefined;
  }

  function compare(key) {
    var isText = !!TEXT_KEYS[key];
    return function (a, b) {
      var av = isText ? text(valueFor(a, key)) : num(valueFor(a, key));
      var bv = isText ? text(valueFor(b, key)) : num(valueFor(b, key));
      if (av < bv) { return -1; }
      if (av > bv) { return 1; }
      return 0;
    };
  }

  headers.forEach(function (th) {
    th.addEventListener("click", function () {
      var key = th.getAttribute("data-key");
      if (sortKey === key) { sortDir = -sortDir; } else { sortKey = key; sortDir = 1; }
      headers.forEach(function (h) { h.classList.remove("sorted-asc", "sorted-desc"); });
      th.classList.add(sortDir === 1 ? "sorted-asc" : "sorted-desc");
      rows.sort(function (a, b) {
        return sortDir * compare(key)(
          bundles[Number(a.getAttribute("data-index"))],
          bundles[Number(b.getAttribute("data-index"))]
        );
      });
      rows.forEach(function (tr) { tbody.appendChild(tr); });
    });
  });

  filter.addEventListener("input", function () {
    var q = filter.value.trim().toLowerCase();
    rows.forEach(function (tr) {
      tr.style.display = (!q || tr.getAttribute("data-search").indexOf(q) !== -1) ? "" : "none";
    });
  });

  closeBtn.addEventListener("click", function () { detail.hidden = true; });

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtMoney(v) {
    if (isBlank(v)) { return "—"; }
    var n = Number(v);
    return isFinite(n)
      ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "—";
  }
  function fmtPct(v) {
    if (isBlank(v)) { return "—"; }
    var n = Number(v);
    return isFinite(n) ? (n * 100).toFixed(1) + "%" : "—";
  }
  function fmtInt(v) {
    if (isBlank(v)) { return "—"; }
    var n = Number(v);
    return isFinite(n) ? Math.round(n).toLocaleString("en-US") : "—";
  }
  function fmtHours(v) {
    if (isBlank(v)) { return "—"; }
    var n = Number(v);
    return isFinite(n) ? n.toFixed(1) + " h" : "—";
  }
  function fmtSize(v) {
    if (isBlank(v)) { return "—"; }
    var n = Number(v);
    return isFinite(n) ? n.toPrecision(6) : "—";
  }
  function stamp(ms) {
    if (isBlank(ms)) { return "—"; }
    var d = new Date(Number(ms));
    return isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 16).replace("T", " ");
  }

  function badgeClass(label) {
    return { bot: "bot", human: "human", hybrid: "hybrid", insufficient_data: "insufficient_data" }[label] || "unknown";
  }

  function netPnl(t) {
    if (t.net_pnl != null) { return t.net_pnl; }
    return (t.pnl == null ? 0 : Number(t.pnl)) + (t.fees == null ? 0 : Number(t.fees));
  }

  function dl(term, value) {
    return "<dt>" + esc(term) + "</dt><dd>" + value + "</dd>";
  }

  function detailHtml(bundle) {
    var f = bundle.features || {};
    var v = bundle.verdict || {};

    var reasons = (v.reasons || []).map(function (r) {
      return "<li>" + esc(r) + "</li>";
    }).join("");

    var notes = (bundle.notes || []).map(function (n) {
      return "<li>" + esc(n) + "</li>";
    }).join("");

    var verdictLine =
      '<p class="verdict-line"><span class="badge badge-' + badgeClass(v.label) + '">' +
      esc(v.label || "") + "</span> · " + esc(v.archetype || "") +
      " · confidence " + esc(fmtPct(v.confidence)) + "</p>";

    var counts = "<dl>" +
      dl("Trades", fmtInt(bundle.n_trades == null ? f.n_trades : bundle.n_trades)) +
      dl("Fills", fmtInt(bundle.n_fills == null ? f.n_fills : bundle.n_fills)) +
      dl("Orders", fmtInt(f.n_orders)) +
      dl("Coins", fmtInt(f.n_coins)) +
      dl("Active days", fmtInt(f.active_days)) +
      "</dl>";

    var pnl = "<dl>" +
      dl("Net PnL", fmtMoney(f.net_pnl)) +
      dl("Gross profit", fmtMoney(f.gross_profit)) +
      dl("Gross loss", fmtMoney(f.gross_loss)) +
      dl("Win rate", fmtPct(f.win_rate)) +
      dl("Episode win rate", fmtPct(f.episode_win_rate)) +
      dl("Episode profit factor", fmtMoney(f.episode_profit_factor)) +
      dl("Median hold", fmtHours(f.median_hold_hours)) +
      dl("Fills per active day", fmtMoney(f.fills_per_active_day)) +
      "</dl>";

    var tradeRows = (bundle.trades || []).map(function (t) {
      return "<tr>" +
        "<td>" + esc(stamp(t.open_time)) + "</td>" +
        "<td>" + esc(t.coin) + "</td>" +
        "<td>" + esc(t.side) + "</td>" +
        '<td class="num">' + esc(fmtSize(t.size)) + "</td>" +
        '<td class="num">' + esc(fmtMoney(netPnl(t))) + "</td>" +
        "</tr>";
    }).join("");

    var trades = (bundle.trades && bundle.trades.length)
      ? '<h3>Closed round trips</h3><div class="trades"><table>' +
        '<thead><tr><th class="text">Opened</th><th class="text">Market</th><th class="text">Side</th><th>Size</th><th>PnL</th></tr></thead>' +
        '<tbody>' + tradeRows + '</tbody></table></div>'
      : '<h3>Closed round trips</h3><p>No closed round trips.</p>';

    return "<h2>" + esc(bundle.address || "") + "</h2>" +
      verdictLine +
      "<h3>Why this verdict</h3><ul>" + (reasons || "<li>—</li>") + "</ul>" +
      (notes ? "<h3>Notes</h3><ul>" + notes + "</ul>" : "") +
      "<h3>Counts</h3>" + counts +
      "<h3>Profit and loss</h3>" + pnl +
      trades;
  }

  rows.forEach(function (tr) {
    tr.addEventListener("click", function () {
      rows.forEach(function (r) { r.classList.remove("selected"); });
      tr.classList.add("selected");
      detailBody.innerHTML = detailHtml(bundles[Number(tr.getAttribute("data-index"))]);
      detail.hidden = false;
      detail.scrollIntoView({ block: "nearest" });
    });
  });
}());
"""

#!/usr/bin/env python3
"""Automatic safety checks for candidate domains.

For each domain it checks:
  - registration (RDAP): free to register, or owned
  - Google Safe Browsing status (Transparency Report)
  - Spamhaus DBL and SURBL blacklists
  - the full Wayback Machine URL list, scanned for porn / gambling / pharma /
    phishing / knock-off pages and Chinese-Japanese-Korean spam slugs
  - the homepage title for each year in the Wayback Machine

Standard library only. Runs one domain at a time with pauses, because the
Wayback Machine and Google rate-limit parallel requests.

Usage:
  python3 vet_domains.py example.com other.com --out results.json
  python3 vet_domains.py --file domains.txt --out results.json
  python3 vet_domains.py example.com --no-titles   # skip yearly titles (faster)
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) domain-vetting-skill"

# Words in archived URLs that point to content the domain itself hosted.
BAD_WORDS = re.compile(
    r"(^|[^a-z])(porn\w*|xxx|sex\w*|nude|naked|escort\w*|hentai|viagra|cialis|pharmacy|"
    r"casino\w*|slots?|poker|betting|gambl\w*|baccarat|togel|gacor|payday|loans?|paypal|"
    r"webscr|keygen|crack|replica|onlyfans|dating|hookup|apk)([^a-z]|$)",
    re.I,
)
# Hacked "buy drug X" pages (e.g. /buy-synthroid-without-prescription/).
DRUG_SLUGS = re.compile(
    r"(without-(a-)?prescription|canadian-pharmacy|-online-pharmacy|buy-(generic|cheap|real)-|"
    r"-price-per-pill|\d+mg|-pills?(-|/|$)|cheap-(jordans?|nike|uggs?|louis|gucci|rolex|"
    r"michael-kors|oakley|ray-?ban))",
    re.I,
)
CJK = re.compile(r"[぀-ヿ一-鿿가-힯]")
TITLE_RED = re.compile(
    r"(\b(casinos?|slots?|gacor|togel|bet|betting|poker|baccarat|porn\w*|sex|xxx|binance|jili\w*)\b|"
    r"官网|官方|体育|娱乐|彩票|博|有限公司|电竞|币安)",
    re.I,
)

SB_STATUS = {
    1: "clean",
    2: "UNSAFE",
    3: "UNSAFE (some pages)",
    4: "check specific URLs",
    5: "unknown",
    6: "no data (normal for small old sites)",
}


def http_get(url: str, timeout: int = 60) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "gzip"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip" or body[:2] == b"\x1f\x8b":
                try:
                    body = gzip.decompress(body)
                except OSError:
                    pass
            return resp.status, body
    except urllib.error.HTTPError as e:
        return e.code, b""
    except Exception:
        return 0, b""


def rdap(domain: str) -> dict:
    code, body = http_get(f"https://rdap.verisign.com/com/v1/domain/{domain}", 30)
    if code == 404:
        return {"status": "FREE"}
    if code != 200:
        return {"status": f"unknown (HTTP {code})"}
    try:
        j = json.loads(body)
    except ValueError:
        return {"status": "registered"}
    registrar = "?"
    for ent in j.get("entities", []):
        if "registrar" in ent.get("roles", []):
            try:
                registrar = ent["vcardArray"][1][1][3]
            except (KeyError, IndexError, TypeError):
                pass
    events = {e.get("eventAction"): e.get("eventDate", "")[:10] for e in j.get("events", [])}
    return {
        "status": "REGISTERED",
        "registrar": registrar,
        "registered_on": events.get("registration"),
        "flags": j.get("status", []),
    }


def safe_browsing(domain: str) -> dict:
    url = (
        "https://transparencyreport.google.com/transparencyreport/api/v3/"
        f"safebrowsing/status?site={domain}"
    )
    for attempt in range(3):
        _, body = http_get(url, 30)
        m = re.search(rb'"sb\.ssr",(\d)', body)
        if m:
            n = int(m.group(1))
            return {"code": n, "status": SB_STATUS.get(n, str(n))}
        time.sleep(20 * (attempt + 1))  # Google served a captcha page: wait and retry
    return {"code": None, "status": "could not read (check by hand)"}


def dnsbl(domain: str) -> dict:
    out = {}
    for name, zone in (("spamhaus_dbl", "dbl.spamhaus.org"), ("surbl", "multi.surbl.org")):
        try:
            ip = socket.gethostbyname(f"{domain}.{zone}")
        except socket.gaierror:
            out[name] = "not listed"
            continue
        if ip.startswith("127.255.255."):
            out[name] = "query refused by this network (unknown)"
        else:
            out[name] = f"LISTED ({ip})"
    return out


def cdx(params: str) -> list[str] | None:
    url = f"https://web.archive.org/cdx/search/cdx?{params}"
    for attempt in range(4):
        code, body = http_get(url, 120)
        text = body.decode("utf-8", "ignore")
        if code == 200 and "<html" not in text[:200].lower():
            return [line.strip() for line in text.splitlines() if line.strip()]
        time.sleep(15 * (attempt + 1))
    return None


def scan_urls(urls: list[str]) -> dict:
    bad, drugs, cjk = [], [], []
    for u in urls:
        uu = urllib.parse.unquote(u)
        path = uu.split("://", 1)[-1]
        # Skip long random tokens (base64 parking params) that cause false hits.
        segs = [s for s in re.split(r"[/?&=#.]", path) if len(s) <= 40]
        joined = " ".join(segs)
        if DRUG_SLUGS.search(path):
            drugs.append(uu)
        elif BAD_WORDS.search(joined):
            bad.append(uu)
        if CJK.search(uu):
            cjk.append(uu)
    return {
        "url_count": len(urls),
        "drug_or_knockoff_pages": drugs[:15],
        "drug_or_knockoff_count": len(drugs),
        "keyword_hits": bad[:15],
        "keyword_hit_count": len(bad),
        "cjk_pages": cjk[:10],
        "cjk_count": len(cjk),
    }


def year_titles(domain: str) -> list[dict]:
    stamps = cdx(
        f"url={domain}/&fl=timestamp&collapse=timestamp:4&filter=statuscode:200"
    ) or []
    out = []
    for ts in stamps:
        _, body = http_get(f"https://web.archive.org/web/{ts}id_/http://{domain}/", 45)
        text = body.decode("utf-8", "ignore")
        m = re.search(r"<title[^>]*>(.*?)</title>", text, re.S | re.I)
        title = html.unescape(m.group(1)).strip()[:110] if m else "(no title)"
        red = bool(CJK.search(title) or TITLE_RED.search(title))
        out.append({"year": ts[:4], "title": title, "red_flag": red})
        time.sleep(4)
    return out


def vet(domain: str, titles: bool) -> dict:
    d = domain.strip().lower().removeprefix("http://").removeprefix("https://")
    d = d.removeprefix("www.").strip("/")
    res: dict = {"domain": d}
    res["registration"] = rdap(d)
    res["google_safe_browsing"] = safe_browsing(d)
    res["blacklists"] = dnsbl(d)
    urls = cdx(f"url={d}/*&fl=original&collapse=urlkey&limit=20000")
    res["archive_scan"] = scan_urls(urls) if urls is not None else {"error": "Wayback unavailable"}
    time.sleep(5)
    if titles:
        res["homepage_titles"] = year_titles(d)

    reasons = []
    if res["google_safe_browsing"]["code"] in (2, 3):
        reasons.append("Google Safe Browsing flags it as unsafe")
    if any(v.startswith("LISTED") for v in res["blacklists"].values()):
        reasons.append("on a spam blacklist")
    scan = res["archive_scan"]
    if scan.get("drug_or_knockoff_count", 0) >= 3:
        reasons.append("hosted drug / knock-off spam pages")
    if titles and any(t["red_flag"] for t in res.get("homepage_titles", [])):
        reasons.append("a homepage title looks like gambling / adult / Chinese spam")
    res["automatic_red_flags"] = reasons
    res["needs_human_look"] = bool(scan.get("keyword_hit_count") or scan.get("cjk_count"))
    return res


def print_summary(r: dict) -> None:
    print(f"\n=== {r['domain']}")
    reg = r["registration"]
    print(f"  registration: {reg['status']}" + (f" ({reg.get('registrar')}, {reg.get('registered_on')})" if reg["status"] == "REGISTERED" else ""))
    print(f"  google safe browsing: {r['google_safe_browsing']['status']}")
    for k, v in r["blacklists"].items():
        print(f"  {k}: {v}")
    s = r["archive_scan"]
    if "error" in s:
        print(f"  archive: {s['error']}")
    else:
        print(f"  archived URLs: {s['url_count']}  drug/knock-off: {s['drug_or_knockoff_count']}  keyword hits: {s['keyword_hit_count']}  CJK pages: {s['cjk_count']}")
        for u in s["drug_or_knockoff_pages"][:5] + s["keyword_hits"][:8] + s["cjk_pages"][:4]:
            print(f"    - {u[:150]}")
    for t in r.get("homepage_titles", []):
        print(f"  {t['year']} {'!!' if t['red_flag'] else '  '} {t['title']}")
    if r["automatic_red_flags"]:
        print("  AUTOMATIC RED FLAGS: " + "; ".join(r["automatic_red_flags"]))
    elif r["needs_human_look"]:
        print("  No automatic red flag, but read the URL hits above (often harmless, e.g. wp-login).")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("domains", nargs="*")
    ap.add_argument("--file", help="text file with one domain per line")
    ap.add_argument("--out", help="write full results as JSON here")
    ap.add_argument("--no-titles", action="store_true", help="skip yearly homepage titles")
    a = ap.parse_args()
    doms = list(a.domains)
    if a.file:
        with open(a.file, encoding="utf-8") as fh:
            doms += [line.strip() for line in fh if line.strip()]
    if not doms:
        ap.error("give at least one domain")
    results = []
    for i, d in enumerate(doms):
        r = vet(d, not a.no_titles)
        print_summary(r)
        sys.stdout.flush()
        results.append(r)
        if i < len(doms) - 1:
            time.sleep(6)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as fh:
            json.dump(results, fh, ensure_ascii=False, indent=2)
        print(f"\nSaved {len(results)} results to {a.out}")


if __name__ == "__main__":
    main()

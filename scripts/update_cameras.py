#!/usr/bin/env python3
"""抓政府「測速執法設置點」CSV，轉成網頁用的 cameras.json。

網頁不能直接抓（對方沒有允許跨網域），所以由 GitHub Actions 每天轉存一次。
每筆：[緯度, 經度, 速限, 方向, 是否區間測速, 地點]
方向：null＝任何方向都提醒；否則 [[行進方向角度, 該方向速限], ...]，北=0、東=90。
看不懂的方向一律當成 null：多提醒一次，好過漏掉。
"""
import csv, datetime, io, json, pathlib, re, sys, urllib.request

URL = ("https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/"
       "EA5E6FCD-B82D-43B7-A5CF-E9893253187E/resource/4A6D5410-0FAE-40A3-A136-EA5094501CF9/download")
OUT = pathlib.Path(__file__).resolve().parent.parent / "cameras.json"
DEG = {"北": 0, "東北": 45, "東": 90, "東南": 135, "南": 180, "西南": 225, "西": 270, "西北": 315}
C = "(東北|東南|西北|西南|[東西南北])"


def number(text):
    found = [int(n) for n in re.findall(r"\d+", text or "") if 20 <= int(n) <= 130]
    return min(found) if found else None


def directions(text):
    """方向文字 → {行進方向: 速限或 None}；看不懂回 None"""
    t = re.sub(r"\s", "", text or "")
    out = {}
    if re.search(r"南北(雙|相)?向|北南雙向|往南北|^南北$", t):
        out.update({0: None, 180: None})
    if re.search(r"東西(雙)?向|西東雙向|往東西", t):
        out.update({90: None, 270: None})

    def pair(m):  # 「北向南」「北往南」＝往南開；後面註明雙向就兩邊都算
        out[DEG[m[2]]] = None
        if "雙向" in t:
            out[DEG[m[1]]] = None
        return "，"
    rest = re.sub(C + "[向往]" + C, pair, re.sub(r"(南北|東西|北南|西東)(雙|相)?向", "，", t))
    for m in re.finditer(C + r"向(\d+)?", rest):  # 「南向」「南向60北向70」
        out[DEG[m[1]]] = number(m[2])
    # 「往南」只認後面接方向用語的，「往南崁方向」是地名
    for m in re.finditer("往" + C + r"(?=方向|向|上|下|側|$|[（(，])", rest):
        out.setdefault(DEG[m[1]], None)
    if "南下" in rest:
        out.setdefault(180, None)
    if "北上" in rest:
        out.setdefault(0, None)
    return out or None


def convert(raw):
    rows = csv.DictReader(io.StringIO(raw.decode("utf-8-sig")))
    result = []
    for r in rows:
        try:
            lat, lon = float(r["Latitude"]), float(r["Longitude"])
        except ValueError:
            continue  # 第二列是中文欄名
        if not (21 <= lat <= 27 and 118 <= lon <= 123):
            continue
        limit, dirs = number(r["limit"]), directions(r["direct"])
        result.append([round(lat, 6), round(lon, 6), limit,
                       None if dirs is None else [[h, v or limit] for h, v in sorted(dirs.items())],
                       int("區間" in r["direct"] + r["limit"] + r["Address"]), r["Address"].strip()])
    return result


def main():
    raw = pathlib.Path(sys.argv[1]).read_bytes() if len(sys.argv) > 1 else \
        urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"}), timeout=90).read()
    cams = convert(raw)
    old = len(json.loads(OUT.read_text("utf-8"))["cams"]) if OUT.exists() else 0
    # 來源壞掉或欄位改版時寧可停在舊資料，也不要發布一份空的
    if len(cams) < max(1000, old * 0.8):
        sys.exit(f"只解析出 {len(cams)} 筆（上次 {old} 筆），不更新")
    today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date().isoformat()
    body = ",\n".join(json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in cams)
    OUT.write_text(f'{{"date":"{today}","source":"內政部警政署 測速執法設置點","cams":[\n{body}\n]}}\n', "utf-8")
    print(today, len(cams), "筆")


if __name__ == "__main__":
    main()

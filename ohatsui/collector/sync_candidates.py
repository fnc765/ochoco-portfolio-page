#!/usr/bin/env python3
"""
おはつい未投稿候補 照合・R2同期スクリプト

ローカルの写真フォルダと、おはついアーカイブ（/api/tweets + /api/image/:id）の
全投稿画像を pHash + dHash（知覚ハッシュ）で照合し、
未投稿の候補画像だけを Cloudflare R2 (ohatui-images / candidates/) に同期する。

特徴:
  - 追加ライブラリ不要（既存の Pillow + requests のみで動作）
  - 色味加工・明るさ調整・X側の再圧縮/リサイズに強い pHash + dHash 併用
  - DL用フル画像は元解像度を維持したまま高画質JPEG変換（無料枠10GBを安全に維持）
  - 一覧表示用の軽量サムネイル (長辺480px) を自動生成
  - 内容ハッシュ (SHA-256先頭16文字) で重複アップロードを回避（Class A節約）
  - 投稿済みになった画像・管理画面で手動除外された画像は自動で候補から削除

使い方:
  1. 照合精度の確認（アップロードなし）:
     python sync_candidates.py --dir /path/to/photos --dry-run

  2. 未投稿候補を R2 に同期:
     CF_API_TOKEN=xxx python sync_candidates.py --dir /path/to/photos --sync

  3. よく使うオプション:
     --recursive          サブフォルダも対象にする
     --phash-max 10       pHash ハミング距離しきい値 (既定: 10)
     --dhash-max 10       dHash ハミング距離しきい値 (既定: 10)
     --max-candidates 200 R2 に保持する未投稿候補の上限枚数 (既定: 200)
     --max-total-mb 500   R2 候補フォルダ合計サイズ上限 MB (既定: 500)
     --jpeg-quality 92    フル画像 JPEG 品質 (既定: 92、解像度は維持)
     --site-url URL       アーカイブサイトURL (既定: https://ochoco-portfolio.pages.dev)
"""

import argparse
import hashlib
import io
import json
import math
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

# Windows ターミナルでの UnicodeEncodeError 防止
if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
if sys.stderr.encoding and sys.stderr.encoding.lower() != "utf-8":
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")

try:
    import requests
    from PIL import Image, ImageOps
except ImportError as e:
    print(f"必要なパッケージが不足しています: {e}")
    print("pip install pillow requests")
    sys.exit(1)

DEFAULT_SITE_URL = os.environ.get("OHATSUI_SITE_URL", "https://ochoco-portfolio.pages.dev").rstrip("/")
R2_BUCKET = os.environ.get("OHATSUI_R2_BUCKET", "ohatui-images")
R2_CANDIDATES_PREFIX = "candidates/"
R2_MANIFEST_KEY = f"{R2_CANDIDATES_PREFIX}manifest.json"
R2_DISMISSED_KEY = f"{R2_CANDIDATES_PREFIX}dismissed.json"

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}
MAX_IMAGE_PIXELS = 50_000_000  # 極端に巨大な画像（DecompressionBomb）防止
THUMB_MAX_EDGE = 480
THUMB_JPEG_QUALITY = 80

# ──────────────────────────────────────
# 知覚ハッシュ (pHash / dHash) — Pillow + math のみ（外部科学計算ライブラリ不要）
# ──────────────────────────────────────

# 32x32 -> 左上 8x8 の 2D DCT-II 用コサインテーブルを事前計算
_DCT_N = 32
_DCT_K = 8
_DCT_COS = [
    [math.cos(math.pi * (2 * x + 1) * k / (2 * _DCT_N)) for x in range(_DCT_N)]
    for k in range(_DCT_K)
]


def _load_normalized_image(source):
    """画像を開いて EXIF Orientation を適用する（解像度は落とさない）"""
    img = Image.open(source)
    if img.width * img.height > MAX_IMAGE_PIXELS:
        raise ValueError(f"画像サイズが大きすぎます: {img.size}")
    return ImageOps.exif_transpose(img)


def _gray_pixels(gray_img: Image.Image) -> list[int]:
    """Pillow 14+ の DeprecationWarning を避けつつグレースケール配列を取得"""
    if hasattr(gray_img, "get_flattened_data"):
        return list(gray_img.get_flattened_data())
    return list(gray_img.getdata())


def compute_dhash(img: Image.Image) -> int:
    """64-bit dHash (隣接ピクセルの輝度差ベース、色味・明るさ補正に強い)"""
    gray = img.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    pixels = _gray_pixels(gray)
    bits = 0
    for y in range(8):
        row = y * 9
        for x in range(8):
            bits = (bits << 1) | (1 if pixels[row + x] > pixels[row + x + 1] else 0)
    return bits


def compute_phash(img: Image.Image) -> int:
    """64-bit pHash (32x32 2D DCT-II の低周波 8x8 ブロック、リサイズ・再圧縮・色味補正に強い)"""
    gray = img.convert("L").resize((_DCT_N, _DCT_N), Image.Resampling.LANCZOS)
    raw = _gray_pixels(gray)
    rows = [raw[y * _DCT_N : (y + 1) * _DCT_N] for y in range(_DCT_N)]

    # 1段目: 各行に対して 1D DCT（先頭8係数のみ）
    row_dct = [
        [sum(row[x] * _DCT_COS[u][x] for x in range(_DCT_N)) for u in range(_DCT_K)]
        for row in rows
    ]

    # 2段目: 各列に対して 1D DCT（先頭8係数のみ） -> 8x8 低周波成分
    dct_low = []
    for v in range(_DCT_K):
        cos_v = _DCT_COS[v]
        for u in range(_DCT_K):
            val = sum(row_dct[y][u] * cos_v[y] for y in range(_DCT_N))
            dct_low.append(val)

    # DC 成分 (0, 0) を除いた 63 成分の中央値をしきい値にする（imagehash.phash と同方式）
    ac = sorted(dct_low[1:])
    median = ac[len(ac) // 2]

    bits = 0
    for val in dct_low:
        bits = (bits << 1) | (1 if val > median else 0)
    return bits


def compute_hashes(img: Image.Image) -> tuple[str, str]:
    """(phash_hex, dhash_hex) を 16桁小文字16進文字列で返す"""
    return f"{compute_phash(img):016x}", f"{compute_dhash(img):016x}"


def hamming_distance(hex_a: str, hex_b: str) -> int:
    """16進ハッシュ文字列どうしのハミング距離"""
    return (int(hex_a, 16) ^ int(hex_b, 16)).bit_count()


def find_best_archive_match(
    phash: str,
    dhash: str,
    archive_items: list[dict],
    phash_max: int,
    dhash_max: int,
) -> dict | None:
    """
    アーカイブ全件と照合し、最も近い一致を返す。
    判定条件:
      - pHash <= phash_max かつ dHash <= dhash_max + 6
      - または dHash <= dhash_max かつ pHash <= phash_max + 6
      - またはどちらかが非常に強い一致 (<= max(4, threshold - 4))
    ※片方だけの偶然の一致（ベタ塗り画像等）を抑えつつ、色味加工による片側ブレを吸収する。
    """
    best = None
    best_score = 999

    strong_p = max(4, phash_max - 4)
    strong_d = max(4, dhash_max - 4)

    for item in archive_items:
        p_dist = hamming_distance(phash, item["phash"])
        d_dist = hamming_distance(dhash, item["dhash"])
        score = p_dist + d_dist
        if score < best_score:
            best_score = score
            best = {
                "tweet_id": item["tweet_id"],
                "created_at": item.get("created_at", ""),
                "text": item.get("text", ""),
                "phash_dist": p_dist,
                "dhash_dist": d_dist,
                "matched": (
                    (p_dist <= phash_max and d_dist <= dhash_max + 6)
                    or (d_dist <= dhash_max and p_dist <= phash_max + 6)
                    or p_dist <= strong_p
                    or d_dist <= strong_d
                ),
            }
    return best


# ──────────────────────────────────────
# 画像変換（フル解像度 JPEG & サムネイル）
# ──────────────────────────────────────


def to_rgb_image(img: Image.Image) -> Image.Image:
    """透過画像も含めて安全に RGB へ変換"""
    if img.mode == "RGB":
        return img
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[3])
        return bg
    return img.convert("RGB")


def encode_full_jpeg(img: Image.Image, quality: int = 92) -> bytes:
    """元解像度を維持したまま高画質 JPEG に変換"""
    rgb = to_rgb_image(img)
    buf = io.BytesIO()
    rgb.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def encode_thumbnail_jpeg(img: Image.Image, max_edge: int = THUMB_MAX_EDGE, quality: int = THUMB_JPEG_QUALITY) -> bytes:
    """一覧表示用の軽量サムネイル JPEG を生成"""
    rgb = to_rgb_image(img).copy()
    rgb.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    rgb.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def extract_taken_at(img: Image.Image, file_path: Path) -> str:
    """EXIF 撮影日時（なければファイル更新日時）を ISO 8601 UTC で返す"""
    try:
        exif = img.getexif()
        if exif:
            # 36867: DateTimeOriginal, 306: DateTime
            for tag_id in (36867, 306):
                val = exif.get(tag_id)
                if isinstance(val, str) and val.strip():
                    dt = datetime.strptime(val.strip()[:19], "%Y:%m:%d %H:%M:%S")
                    # EXIF は通常ローカル時刻のためローカル TZ 扱い -> UTC
                    local_tz = datetime.now().astimezone().tzinfo
                    return dt.replace(tzinfo=local_tz).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        pass
    mtime = file_path.stat().st_mtime
    return datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def compute_file_id(file_path: Path) -> str:
    """ファイル内容の SHA-256 先頭 16 文字（小文字 hex）"""
    h = hashlib.sha256()
    with file_path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


# ──────────────────────────────────────
# アーカイブ取得 & ローカルキャッシュ
# ──────────────────────────────────────


def load_json_cache(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_json_cache(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def sync_archive_hashes(site_url: str, cache_path: Path, recent_days: int | None = None) -> list[dict]:
    """
    /api/tweets と /api/image/:id から投稿済み画像のハッシュを取得し、ローカルにキャッシュする。
    """
    cache = load_json_cache(cache_path)

    print(f"[archive] ツイート一覧を取得中: {site_url}/api/tweets")
    resp = requests.get(f"{site_url}/api/tweets", timeout=30)
    resp.raise_for_status()
    tweets = resp.json()
    if not isinstance(tweets, list):
        raise RuntimeError("/api/tweets のレスポンス形式が不正です")

    image_tweets = [t for t in tweets if t.get("image_url")]
    print(f"[archive] 全 {len(tweets)} 件中、画像付き {len(image_tweets)} 件")

    cutoff_iso = None
    if recent_days is not None and recent_days > 0:
        cutoff = datetime.now(timezone.utc).timestamp() - recent_days * 86400
        cutoff_iso = datetime.fromtimestamp(cutoff, tz=timezone.utc).isoformat().replace("+00:00", "Z")

    fetched = 0
    skipped = 0
    failed = 0

    for t in image_tweets:
        tid = str(t.get("id") or t.get("tweet_id") or "")
        if not tid:
            continue
        if tid in cache:
            skipped += 1
            continue

        img_url = f"{site_url}/api/image/{tid}"
        try:
            r = requests.get(img_url, timeout=30)
            if not r.ok:
                failed += 1
                continue
            ct = (r.headers.get("Content-Type") or "").lower()
            if "svg" in ct or not ct.startswith("image/"):
                # プレースホルダー SVG や非画像はスキップ
                failed += 1
                continue

            img = _load_normalized_image(io.BytesIO(r.content))
            ph, dh = compute_hashes(img)
            cache[tid] = {
                "tweet_id": tid,
                "phash": ph,
                "dhash": dh,
                "created_at": t.get("created_at", ""),
                "text": (t.get("text") or "")[:60],
            }
            fetched += 1
            if fetched % 20 == 0:
                print(f"  [archive] 新規ハッシュ計算中... {fetched} 件完了")
                save_json_cache(cache_path, cache)
            time.sleep(0.08)
        except Exception as e:
            print(f"  [archive] 画像取得/解析失敗 ({tid}): {type(e).__name__}: {e}")
            failed += 1

    if fetched > 0:
        save_json_cache(cache_path, cache)

    print(f"[archive] キャッシュ完了: 既存 {skipped} 件 / 新規 {fetched} 件 / スキップ {failed} 件")

    items = list(cache.values())
    if cutoff_iso:
        items = [x for x in items if x.get("created_at", "") >= cutoff_iso]
        print(f"[archive] 直近 {recent_days} 日フィルタ適用: {len(items)} 件を照合対象")
    return items


# ──────────────────────────────────────
# ローカルフォルダのスキャン & キャッシュ
# ──────────────────────────────────────


def scan_local_photos(photo_dir: Path, cache_path: Path, recursive: bool = False) -> list[dict]:
    """ローカルフォルダの画像をスキャンしてメタデータ＋ハッシュを返す（更新時のみ再計算）"""
    if not photo_dir.is_dir():
        print(f"エラー: フォルダが見つかりません: {photo_dir}")
        sys.exit(1)

    cache = load_json_cache(cache_path)
    iterator = photo_dir.rglob("*") if recursive else photo_dir.iterdir()
    files = sorted(
        p for p in iterator
        if p.is_file() and not p.is_symlink() and p.suffix.lower() in IMAGE_EXTENSIONS
    )
    print(f"[local] {len(files)} 枚の画像を検出: {photo_dir}")

    results = []
    updated = 0
    seen_keys = set()

    for p in files:
        rel = str(p.relative_to(photo_dir))
        seen_keys.add(rel)
        st = p.stat()
        cached = cache.get(rel)

        if cached and cached.get("mtime_ns") == st.st_mtime_ns and cached.get("size") == st.st_size:
            entry = dict(cached)
            entry["abs_path"] = p
            results.append(entry)
            continue

        try:
            img = _load_normalized_image(p)
            ph, dh = compute_hashes(img)
            file_id = compute_file_id(p)
            taken_at = extract_taken_at(img, p)
            entry = {
                "id": file_id,
                "rel_path": rel,
                "filename": p.name,
                "mtime_ns": st.st_mtime_ns,
                "size": st.st_size,
                "width": img.width,
                "height": img.height,
                "taken_at": taken_at,
                "phash": ph,
                "dhash": dh,
            }
            cache[rel] = entry
            updated += 1
            entry_with_path = dict(entry)
            entry_with_path["abs_path"] = p
            results.append(entry_with_path)
        except Exception as e:
            print(f"  [local] 読み込み失敗 ({rel}): {type(e).__name__}: {e}")

    # 削除されたファイルのキャッシュ掃除
    removed = [k for k in list(cache.keys()) if k not in seen_keys]
    for k in removed:
        del cache[k]

    if updated > 0 or removed:
        save_json_cache(cache_path, cache)

    # 同一内容の重複ファイルを id で重複排除（新しいパスを優先）
    dedup = {}
    for item in results:
        dedup[item["id"]] = item
    dedup_list = list(dedup.values())
    # 撮影日時の新しい順にソート
    dedup_list.sort(key=lambda x: x.get("taken_at", ""), reverse=True)
    return dedup_list


# ──────────────────────────────────────
# Cloudflare R2 REST API（upload_images.py と同じ CF_API_TOKEN 方式）
# ──────────────────────────────────────


class R2RestClient:
    def __init__(self, api_token: str, account_id: str | None = None, bucket: str = R2_BUCKET):
        self.api_token = api_token
        self.bucket = bucket
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {api_token}"})
        self.account_id = account_id or self._fetch_account_id()

    def _fetch_account_id(self) -> str:
        resp = self.session.get("https://api.cloudflare.com/client/v4/accounts", timeout=30)
        resp.raise_for_status()
        results = resp.json().get("result") or []
        if not results:
            raise RuntimeError("CF_API_TOKEN から Cloudflare Account ID を取得できませんでした")
        return results[0]["id"]

    def _obj_url(self, key: str) -> str:
        return (
            f"https://api.cloudflare.com/client/v4/accounts/{self.account_id}"
            f"/r2/buckets/{self.bucket}/objects/{key}"
        )

    def get_json(self, key: str, default):
        resp = self.session.get(self._obj_url(key), timeout=30)
        if resp.status_code == 404:
            return default
        resp.raise_for_status()
        try:
            return resp.json()
        except Exception:
            return default

    def exists(self, key: str) -> bool:
        resp = self.session.head(self._obj_url(key), timeout=30)
        if resp.status_code == 200:
            return True
        if resp.status_code == 404:
            return False
        resp.raise_for_status()
        return False

    def put_bytes(self, key: str, data: bytes, content_type: str):
        resp = self.session.put(
            self._obj_url(key),
            headers={"Content-Type": content_type},
            data=data,
            timeout=120,
        )
        if not resp.ok:
            raise RuntimeError(f"R2 PUT 失敗 ({key}): {resp.status_code} {resp.text[:200]}")

    def delete(self, key: str):
        resp = self.session.delete(self._obj_url(key), timeout=30)
        if resp.status_code not in (200, 204, 404):
            print(f"  [R2] DELETE 警告 ({key}): {resp.status_code} {resp.text[:150]}")


# ──────────────────────────────────────
# 同期処理
# ──────────────────────────────────────


def sync_to_r2(
    unposted: list[dict],
    r2: R2RestClient,
    max_candidates: int,
    max_total_mb: float,
    jpeg_quality: int,
    include_dismissed: bool = False,
):
    """未投稿候補を R2 に同期（無料枠ガード・差分アップロード・不要削除付き）"""
    existing_manifest = r2.get_json(R2_MANIFEST_KEY, {"items": []})
    existing_items = {item["id"]: item for item in existing_manifest.get("items", [])}

    dismissed_ids = set()
    if not include_dismissed:
        dismissed_data = r2.get_json(R2_DISMISSED_KEY, {"ids": []})
        dismissed_ids = set(dismissed_data.get("ids", []))
        if dismissed_ids:
            print(f"[sync] 管理画面で手動除外済みの候補: {len(dismissed_ids)} 件をスキップ")

    # 手動除外フィルタ + 枚数上限
    target_pool = [c for c in unposted if c["id"] not in dismissed_ids]
    if len(target_pool) > max_candidates:
        print(f"[sync] 枚数上限 ({max_candidates} 枚) により新しい順に絞り込み ({len(target_pool)} -> {max_candidates})")
        target_pool = target_pool[:max_candidates]

    max_bytes = int(max_total_mb * 1024 * 1024)
    total_bytes = 0
    new_manifest_items = []
    uploaded_count = 0
    reused_count = 0
    skipped_quota = 0

    for item in target_pool:
        cid = item["id"]
        thumb_key = f"{R2_CANDIDATES_PREFIX}thumb/{cid}.jpg"
        full_key = f"{R2_CANDIDATES_PREFIX}full/{cid}.jpg"

        # すでに R2 にある場合は再アップロードしない（Class A 節約）
        if cid in existing_items and existing_items[cid].get("full_bytes"):
            est_size = existing_items[cid]["full_bytes"] + existing_items[cid].get("thumb_bytes", 0)
            if total_bytes + est_size > max_bytes:
                skipped_quota += 1
                continue
            total_bytes += est_size
            reused = dict(existing_items[cid])
            # ローカルのファイル名や撮影日時が更新されていれば反映
            reused["filename"] = Path(item["filename"]).stem + ".jpg"
            reused["original_filename"] = item["filename"]
            reused["taken_at"] = item["taken_at"]
            new_manifest_items.append(reused)
            reused_count += 1
            continue

        # 新規アップロード: 元解像度維持 JPEG + サムネイル生成
        try:
            img = _load_normalized_image(item["abs_path"])
            full_bytes = encode_full_jpeg(img, quality=jpeg_quality)
            thumb_bytes = encode_thumbnail_jpeg(img)
        except Exception as e:
            print(f"  [sync] 変換失敗 ({item['filename']}): {type(e).__name__}: {e}")
            continue

        pair_size = len(full_bytes) + len(thumb_bytes)
        if total_bytes + pair_size > max_bytes:
            skipped_quota += 1
            print(f"  [sync] 容量上限 ({max_total_mb:.0f} MB) 到達のため以降をスキップ")
            break

        r2.put_bytes(thumb_key, thumb_bytes, "image/jpeg")
        r2.put_bytes(full_key, full_bytes, "image/jpeg")
        total_bytes += pair_size
        uploaded_count += 1

        download_name = Path(item["filename"]).stem + ".jpg"
        new_manifest_items.append({
            "id": cid,
            "filename": download_name,
            "original_filename": item["filename"],
            "taken_at": item["taken_at"],
            "width": item["width"],
            "height": item["height"],
            "full_bytes": len(full_bytes),
            "thumb_bytes": len(thumb_bytes),
            "uploaded_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        })
        print(
            f"  [sync] ↑ {item['filename']} ({item['width']}x{item['height']}, "
            f"full={len(full_bytes)/1024:.0f}KB, thumb={len(thumb_bytes)/1024:.0f}KB)"
        )

    # 投稿済みになった or ローカルから消えた古い候補を R2 から自動削除（DELETE は無料）
    keep_ids = {item["id"] for item in new_manifest_items}
    deleted_count = 0
    for old_id in list(existing_items.keys()):
        if old_id not in keep_ids:
            r2.delete(f"{R2_CANDIDATES_PREFIX}thumb/{old_id}.jpg")
            r2.delete(f"{R2_CANDIDATES_PREFIX}full/{old_id}.jpg")
            deleted_count += 1
            print(f"  [sync] 🗑 削除（投稿済み/対象外）: {existing_items[old_id].get('filename', old_id)}")

    # manifest.json を 1 ファイル更新
    manifest_payload = {
        "updated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "total_bytes": total_bytes,
        "count": len(new_manifest_items),
        "items": new_manifest_items,
    }
    r2.put_bytes(
        R2_MANIFEST_KEY,
        json.dumps(manifest_payload, ensure_ascii=False, indent=2).encode("utf-8"),
        "application/json; charset=utf-8",
    )

    print("\n--- R2 同期サマリー ---")
    print(f"未投稿候補（R2保持中）: {len(new_manifest_items)} 枚 ({total_bytes / (1024 * 1024):.1f} MB / 上限 {max_total_mb:.0f} MB)")
    print(f"新規アップロード: {uploaded_count} 枚 / 既存再利用: {reused_count} 枚 / 自動削除: {deleted_count} 枚")
    if skipped_quota:
        print(f"容量上限により保留: {skipped_quota} 枚")


def main():
    parser = argparse.ArgumentParser(description="おはつい未投稿候補 照合・R2同期スクリプト")
    parser.add_argument("--dir", required=True, help="ローカルの候補写真フォルダパス")
    parser.add_argument("--recursive", action="store_true", help="サブフォルダも再帰スキャンする")
    parser.add_argument("--site-url", default=DEFAULT_SITE_URL, help=f"おはついアーカイブURL (既定: {DEFAULT_SITE_URL})")
    parser.add_argument("--cache-dir", default=str(Path.home() / ".cache" / "ohatsui-candidates"), help="ハッシュキャッシュ保存先")
    parser.add_argument("--phash-max", type=int, default=10, help="pHash 一致判定しきい値 (既定: 10)")
    parser.add_argument("--dhash-max", type=int, default=10, help="dHash 一致判定しきい値 (既定: 10)")
    parser.add_argument("--recent-days", type=int, default=None, help="直近N日以内のみ照合（省略時は全件照合）")
    parser.add_argument("--max-candidates", type=int, default=200, help="R2 に置く未投稿候補の上限枚数 (既定: 200)")
    parser.add_argument("--max-total-mb", type=float, default=500.0, help="R2 候補合計サイズ上限 MB (既定: 500)")
    parser.add_argument("--jpeg-quality", type=int, default=92, help="フル画像 JPEG 品質 1-95 (既定: 92、解像度は維持)")
    parser.add_argument("--include-dismissed", action="store_true", help="管理画面で手動除外した候補も再度対象にする")

    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="照合結果のみ表示（R2 への変更なし）")
    mode.add_argument("--sync", action="store_true", help="未投稿候補を R2 に同期")

    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    archive_items = sync_archive_hashes(
        site_url=args.site_url.rstrip("/"),
        cache_path=cache_dir / "archive_hashes.json",
        recent_days=args.recent_days,
    )
    local_items = scan_local_photos(
        photo_dir=Path(args.dir),
        cache_path=cache_dir / "local_hashes.json",
        recursive=args.recursive,
    )

    posted = []
    unposted = []
    for item in local_items:
        match = find_best_archive_match(
            item["phash"],
            item["dhash"],
            archive_items,
            phash_max=args.phash_max,
            dhash_max=args.dhash_max,
        )
        item["best_match"] = match
        if match and match["matched"]:
            posted.append(item)
        else:
            unposted.append(item)

    print(f"\n=== 照合結果 (pHash<={args.phash_max}, dHash<={args.dhash_max}) ===")
    print(f"ローカル画像: {len(local_items)} 枚 | 投稿済み: {len(posted)} 枚 | 未投稿候補: {len(unposted)} 枚")

    if args.dry_run:
        print("\n--- 投稿済みと判定された画像 ---")
        for item in posted[:30]:
            m = item["best_match"]
            print(
                f"  [済] {item['filename']} -> tweet {m['tweet_id']} ({m['created_at'][:10]}) "
                f"[p={m['phash_dist']}, d={m['dhash_dist']}]"
            )
        if len(posted) > 30:
            print(f"  ... 他 {len(posted) - 30} 枚")

        print("\n--- 未投稿候補（最も近い過去画像との距離も参考表示） ---")
        for item in unposted[:30]:
            m = item["best_match"]
            near = f"最近傍: {m['created_at'][:10]} [p={m['phash_dist']}, d={m['dhash_dist']}]" if m else "アーカイブなし"
            print(f"  [未] {item['filename']} ({item['width']}x{item['height']}) | {near}")
        if len(unposted) > 30:
            print(f"  ... 他 {len(unposted) - 30} 枚")
        return

    # --sync モード
    api_token = os.environ.get("CF_API_TOKEN", "").strip()
    if not api_token:
        print("エラー: 環境変数 CF_API_TOKEN が未設定です")
        sys.exit(1)

    r2 = R2RestClient(
        api_token=api_token,
        account_id=os.environ.get("CF_ACCOUNT_ID", "").strip() or None,
        bucket=R2_BUCKET,
    )
    print(f"[R2] 接続完了 (account={r2.account_id[:8]}..., bucket={r2.bucket})")

    sync_to_r2(
        unposted=unposted,
        r2=r2,
        max_candidates=args.max_candidates,
        max_total_mb=args.max_total_mb,
        jpeg_quality=args.jpeg_quality,
        include_dismissed=args.include_dismissed,
    )


if __name__ == "__main__":
    main()

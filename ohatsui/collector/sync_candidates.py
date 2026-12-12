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

  3. フォルダ監視で撮影ごとに自動判定＆R2同期:
     python sync_candidates.py --recursive --solo-only --watch

  4. よく使うオプション:
     --recursive          サブフォルダも対象にする
     --solo-only          Gemini API で「本人ソロ写真」だけに絞り込む (要 GEMINI_API_KEY)
     --ref-image PATH     本人アバター参照画像（複数指定可、省略時はアーカイブ最新3枚を自動使用）
     --gemini-model NAME  使用する Gemini モデル (既定: gemini-3.5-flash)
     --phash-max 10       pHash ハミング距離しきい値 (既定: 10)
     --dhash-max 10       dHash ハミング距離しきい値 (既定: 10)
     --max-candidates 200 R2 に保持する未投稿候補の上限枚数 (既定: 200)
     --max-total-mb 500   R2 候補フォルダ合計サイズ上限 MB (既定: 500)
     --jpeg-quality 92    フル画像 JPEG 品質 (既定: 92、解像度は維持)
     --site-url URL       アーカイブサイトURL (既定: https://ochoco-portfolio.pages.dev)
"""

import argparse
import base64
import hashlib
import io
import json
import math
import os
import re
import signal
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
    from PIL import Image, ImageFilter, ImageOps
except ImportError as e:
    print(f"必要なパッケージが不足しています: {e}")
    print("pip install pillow requests")
    sys.exit(1)

DEFAULT_ENV_FILE = Path.home() / ".config" / "ohatsui-candidates.env"
DEFAULT_SITE_URL = os.environ.get("OHATSUI_SITE_URL", "https://ochoco-portfolio.pages.dev").rstrip("/")
DEFAULT_GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash")
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
R2_BUCKET = os.environ.get("OHATSUI_R2_BUCKET", "ohatui-images")


def load_env_file(path: Path) -> bool:
    """
    KEY=VALUE 形式の .env ファイルを読み込み、未設定の環境変数のみ補完する。
    既存の環境変数（コマンドライン指定等）は上書きしない。
    """
    if not path.is_file():
        return False
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not key:
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if val and not os.environ.get(key):
            os.environ[key] = val
    return True
R2_CANDIDATES_PREFIX = "candidates/"
R2_MANIFEST_KEY = f"{R2_CANDIDATES_PREFIX}manifest.json"
R2_DISMISSED_KEY = f"{R2_CANDIDATES_PREFIX}dismissed.json"
R2_AVATARS_KEY = f"{R2_CANDIDATES_PREFIX}avatars.json"
R2_AVATAR_IMG_PREFIX = f"{R2_CANDIDATES_PREFIX}avatars/"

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


def compute_struct_vec(img: Image.Image) -> list[int]:
    """
    ぼかした 16x16 グレースケールのゼロ平均・単位長ベクトル（-127..127 の整数配列）を返す。
    カメラ角度や目線を少し調整した「同じ構図の別テイク」でも高い相関 (0.85〜0.98) を示す。
    """
    gray = img.convert("L")
    blurred = gray.resize((32, 32), Image.Resampling.LANCZOS).filter(ImageFilter.GaussianBlur(radius=1.5))
    small = blurred.resize((16, 16), Image.Resampling.LANCZOS)
    px = _gray_pixels(small)
    mean = sum(px) / len(px)
    centered = [v - mean for v in px]
    norm = math.sqrt(sum(v * v for v in centered))
    if norm <= 1e-6:
        return [0] * 256
    # 単位ベクトルの各要素はおよそ [-0.5, 0.5] 程度のため、250倍して [-127, 127] に量子化
    return [max(-127, min(127, int(round((v / norm) * 250.0)))) for v in centered]


def compute_edge_vec(img: Image.Image) -> list[int]:
    """
    輪郭強度（FIND_EDGES → ガウシアンぼかし → 16x16）のゼロ平均・単位長ベクトル。
    VRChat のライト ON/OFF（逆光で暗い顔 vs ライトを当てた明るい顔）のように
    明暗が反転してもシルエット・輪郭位置が一致していれば高い相関 (0.70〜0.97) を示す。
    """
    gray = img.convert("L").resize((128, 128), Image.Resampling.LANCZOS)
    edges = gray.filter(ImageFilter.FIND_EDGES).filter(ImageFilter.GaussianBlur(radius=3.0))
    small = edges.resize((16, 16), Image.Resampling.LANCZOS)
    px = _gray_pixels(small)
    mean = sum(px) / len(px)
    centered = [v - mean for v in px]
    norm = math.sqrt(sum(v * v for v in centered))
    if norm <= 1e-6:
        return [0] * 256
    return [max(-127, min(127, int(round((v / norm) * 250.0)))) for v in centered]


def struct_similarity(vec_a: list[int] | None, vec_b: list[int] | None) -> float | None:
    """構造ベクトルどうしのコサイン類似度 (-1.0〜1.0)"""
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        return None
    dot = 0
    na = 0
    nb = 0
    for x, y in zip(vec_a, vec_b):
        dot += x * y
        na += x * x
        nb += y * y
    if na == 0 or nb == 0:
        return None
    return dot / math.sqrt(na * nb)


def extract_vrc_world(img: Image.Image) -> tuple[str | None, str | None]:
    """VRChat PNG の XMP メタデータから (WorldID, WorldDisplayName) を抽出する"""
    try:
        xmp = img.info.get("XML:com.adobe.xmp") or img.info.get("xmp")
        if not xmp:
            return None, None
        if isinstance(xmp, bytes):
            xmp = xmp.decode("utf-8", errors="ignore")
        wid_m = re.search(r"<vrc:WorldID>([^<]+)</vrc:WorldID>", xmp)
        wname_m = re.search(r"<vrc:WorldDisplayName>([^<]+)</vrc:WorldDisplayName>", xmp)
        wid = wid_m.group(1).strip() if wid_m else None
        wname = wname_m.group(1).strip() if wname_m else None
        return (wid or None), (wname or None)
    except Exception:
        return None, None


def _parse_iso_ts(iso_str: str | None) -> float | None:
    if not iso_str:
        return None
    try:
        return datetime.fromisoformat(iso_str.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _format_time_delta(dt_sec: float) -> str:
    sec = int(round(dt_sec))
    if sec < 60:
        return f"{sec}秒差"
    mins = sec // 60
    if mins < 60:
        return f"{mins}分差"
    return f"{mins // 60}時間差"


def find_similar_posted(
    item: dict,
    posted_local_items: list[dict],
    archive_items: list[dict],
    ncc_min: float = 0.84,
    same_world_ncc_min: float = 0.78,
    edge_ncc_min: float = 0.72,
    same_world_edge_min: float = 0.64,
    same_world_window_sec: float = 600.0,
    phash_sim_max: int = 16,
    dhash_sim_max: int = 16,
) -> dict | None:
    """
    未投稿候補に対して「既に似た構図のおはついを上げているかも？」を判定する。
    ※撮影時刻やワールド一致だけでは絶対に判定せず、必ず視覚的な構図類似
      (輝度構造 NCC / 輪郭構造 edgeNCC / pHash・dHash) を条件にする。
    """
    best = None
    best_rank = -1.0

    item_ts = _parse_iso_ts(item.get("taken_at"))
    item_wid = item.get("world_id")
    item_svec = item.get("svec")
    item_evec = item.get("evec")

    # 1. ローカルに残っている投稿済み写真との比較（同じ構図の別テイク・ライト変更・ワールド情報も活用）
    for p_item in posted_local_items:
        pm = p_item.get("best_match")
        if not pm:
            continue
        ph = hamming_distance(item["phash"], p_item["phash"])
        dh = hamming_distance(item["dhash"], p_item["dhash"])
        ncc = struct_similarity(item_svec, p_item.get("svec"))
        encc = struct_similarity(item_evec, p_item.get("evec"))

        same_world = bool(item_wid and p_item.get("world_id") and item_wid == p_item.get("world_id"))
        p_ts = _parse_iso_ts(p_item.get("taken_at"))
        dt_sec = abs(item_ts - p_ts) if (item_ts is not None and p_ts is not None) else None
        near_time = same_world and dt_sec is not None and dt_sec <= same_world_window_sec

        # 輝度NCCと輪郭NCCのうち高い方を代表スコアにする
        best_vis = max(
            ncc if ncc is not None else -1.0,
            encc if encc is not None else -1.0,
        )

        is_similar = False
        reason = ""
        if near_time and (
            (ncc is not None and ncc >= same_world_ncc_min)
            or (encc is not None and encc >= same_world_edge_min)
        ):
            is_similar = True
            via_edge = (ncc is None or ncc < same_world_ncc_min) and encc is not None
            label = "ライト/明るさ違いの別テイク" if via_edge else "同じ構図の別テイク"
            reason = f"{label} ({_format_time_delta(dt_sec)}・類似度{int(round(best_vis * 100))}%)"
        elif (ncc is not None and ncc >= ncc_min) or (encc is not None and encc >= edge_ncc_min):
            is_similar = True
            if same_world and dt_sec is not None and dt_sec <= 3600:
                reason = f"同じ構図の別テイク ({_format_time_delta(dt_sec)}・類似度{int(round(best_vis * 100))}%)"
            else:
                reason = f"構図が類似 (類似度{int(round(best_vis * 100))}%)"
        elif (ph <= phash_sim_max and dh <= dhash_sim_max) or (ph + dh <= 30):
            is_similar = True
            sim_pct = int(round(best_vis * 100)) if best_vis > 0 else max(0, 100 - int((ph + dh) * 1.5))
            reason = f"構図が類似 (類似度{sim_pct}%)"

        if is_similar:
            sim_pct = int(round(best_vis * 100)) if best_vis > 0 else max(0, 100 - int((ph + dh) * 1.5))
            rank = (best_vis if best_vis > 0 else 0.75) + (0.05 if same_world else 0.0)
            if rank > best_rank:
                best_rank = rank
                best = {
                    "tweet_id": pm["tweet_id"],
                    "created_at": pm.get("created_at", ""),
                    "reason": reason,
                    "similarity": sim_pct,
                    "phash_dist": ph,
                    "dhash_dist": dh,
                    "same_world": same_world,
                }

    # 2. アーカイブ全件との比較（ローカルに元ファイルが残っていない過去投稿の類似構図も検知）
    for a_item in archive_items:
        ph = hamming_distance(item["phash"], a_item["phash"])
        dh = hamming_distance(item["dhash"], a_item["dhash"])
        ncc = struct_similarity(item_svec, a_item.get("svec"))
        encc = struct_similarity(item_evec, a_item.get("evec"))
        best_vis = max(
            ncc if ncc is not None else -1.0,
            encc if encc is not None else -1.0,
        )

        is_similar = False
        if (ncc is not None and ncc >= ncc_min) or (encc is not None and encc >= edge_ncc_min):
            is_similar = True
            sim_pct = int(round(best_vis * 100))
            reason = f"過去投稿と構図が類似 (類似度{sim_pct}%)"
            rank = best_vis
        elif (ph <= phash_sim_max and dh <= dhash_sim_max) or (ph + dh <= 28):
            is_similar = True
            sim_pct = int(round(best_vis * 100)) if best_vis > 0 else max(0, 100 - int((ph + dh) * 1.5))
            reason = f"過去投稿と構図が類似 (類似度{sim_pct}%)"
            rank = best_vis if best_vis > 0 else (1.0 - (ph + dh) / 64.0)
        else:
            continue

        if is_similar and rank > best_rank:
            best_rank = rank
            best = {
                "tweet_id": a_item["tweet_id"],
                "created_at": a_item.get("created_at", ""),
                "reason": reason,
                "similarity": sim_pct,
                "phash_dist": ph,
                "dhash_dist": dh,
                "same_world": False,
            }

    return best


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
    session = requests.Session()
    resp = session.get(f"{site_url}/api/tweets", timeout=30)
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
            r = session.get(img_url, timeout=30)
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
                "svec": compute_struct_vec(img),
                "evec": compute_edge_vec(img),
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

        if (
            cached
            and cached.get("mtime_ns") == st.st_mtime_ns
            and cached.get("size") == st.st_size
            and "svec" in cached
            and "evec" in cached
            and "world_id" in cached
        ):
            entry = dict(cached)
            entry["abs_path"] = p
            results.append(entry)
            continue

        try:
            img = _load_normalized_image(p)
            ph, dh = compute_hashes(img)
            svec = compute_struct_vec(img)
            evec = compute_edge_vec(img)
            world_id, world_name = extract_vrc_world(img)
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
                "svec": svec,
                "evec": evec,
                "world_id": world_id,
                "world_name": world_name,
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

    def get_bytes(self, key: str) -> bytes | None:
        resp = self.session.get(self._obj_url(key), timeout=30)
        if resp.status_code == 404:
            return None
        resp.raise_for_status()
        return resp.content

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
# Gemini API による「本人ソロ写真」判定フィルタ（無料枠対応・結果キャッシュ付き）
# ──────────────────────────────────────

SOLO_PROMPT = (
    "あなたはVRChatの写真選別アシスタントです。\n"
    "最初に提示する AVATAR 参照画像は、ユーザー本人が所有する各VRChatアバターの『顔まわり』の見本です。\n"
    "【重要：衣装無視・顔特化ルール】\n"
    "服装・季節衣装・帽子・髪飾り・ワールド照明による色かぶり・背景の違いは『完全に無視』してください。\n"
    "目の形状・瞳のハイライトと色・前髪や横髪の造形と髪色・ケモ耳/ツノ・特徴的な眼鏡などの『頭部・顔パーツの特徴のみ』を見て、"
    "どの登録 AVATAR (id) と同一アバターかを判定してください。\n\n"
    "次に提示する各 CANDIDATE 画像（id付き）について、以下の基準で厳密に判定し JSON 配列のみを返してください。\n"
    "1. avatar_count: 画像内に写っている3Dアバター（人物）の人数。0, 1, 2... の整数。\n"
    "   ※壁の絵・看板・落書きなどの2Dイラストや手書き文字は人数に含めない。\n"
    "   ※顔や体の一部が見切れていても、別アバターが一緒に写っていれば2人以上とする。\n"
    "2. matched_avatar_id: 写っているアバターが登録 AVATAR のいずれかに一致する場合、その AVATAR の id 文字列。"
    "どの登録 AVATAR にも一致しない他人アバターのみの場合や、0人の場合は空文字 \"\"。\n"
    "   ※2人以上写っていて本人が含まれる場合も、本人に該当する AVATAR の id を入れてよい（ただし is_solo_self は false にする）。\n"
    "3. matches_self: matched_avatar_id が空でない（本人の登録アバターが含まれる）なら true、それ以外は false。\n"
    "4. is_solo_self: 以下のすべてを満たす場合のみ true：\n"
    "   - avatar_count がちょうど 1 である（2ショット・集合写真・0人は false）\n"
    "   - matched_avatar_id が登録 AVATAR のいずれかである（未登録の他人アバターのソロは false）\n"
    "   - 風景のみ、ペン文字メッセージのみ、壁や床のミスショットではない\n"
    "5. reason: 15文字以内の簡潔な日本語理由（例: 白髪メガネのソロ, 2ショット, 別アバターのソロ, ペン文字のみ, ミスショット）。"
)

SOLO_RESPONSE_SCHEMA = {
    "type": "ARRAY",
    "items": {
        "type": "OBJECT",
        "properties": {
            "id": {"type": "STRING"},
            "avatar_count": {"type": "INTEGER"},
            "matched_avatar_id": {"type": "STRING"},
            "matches_self": {"type": "BOOLEAN"},
            "is_solo_self": {"type": "BOOLEAN"},
            "reason": {"type": "STRING"},
        },
        "required": ["id", "avatar_count", "matched_avatar_id", "matches_self", "is_solo_self", "reason"],
    },
}


def load_reference_images(
    ref_paths: list[str] | None,
    site_url: str,
    archive_items: list[dict],
    ref_cache_dir: Path,
    auto_count: int = 3,
) -> tuple[list[bytes], str]:
    """後方互換ヘルパー: 単一アバター前提の参照画像バイト配列と署名を返す"""
    avatar_defs, ref_sig = load_avatar_references(
        ref_paths=ref_paths,
        r2_client=None,
        site_url=site_url,
        archive_items=archive_items,
        ref_cache_dir=ref_cache_dir,
        auto_count=auto_count,
    )
    blobs = [img for av in avatar_defs for img in av["images"]]
    return blobs, ref_sig


def load_avatar_references(
    ref_paths: list[str] | None,
    r2_client,
    site_url: str,
    archive_items: list[dict],
    ref_cache_dir: Path,
    auto_count: int = 3,
) -> tuple[list[dict], str]:
    """
    複数アバター対応の顔参照定義リストとキャッシュ署名ハッシュを返す。
    優先順:
      1. --ref-image 手動指定
      2. R2 の candidates/avatars.json（Web管理画面から切り抜き登録した複数アバター）
      3. フォールバック: アーカイブ最新投稿から自動取得・固定した参照画像
    戻り値の各要素: {"id": str, "name": str, "images": list[bytes], "is_named": bool}
    """
    avatar_defs: list[dict] = []
    sig_parts: list[str] = []

    if ref_paths:
        blobs: list[bytes] = []
        for raw_p in ref_paths:
            p = Path(raw_p)
            if not p.is_file():
                raise FileNotFoundError(f"参照画像が見つかりません: {p}")
            img = _load_normalized_image(p)
            thumb = encode_thumbnail_jpeg(img)
            blobs.append(thumb)
            sig_parts.append(hashlib.sha256(thumb).hexdigest()[:12])
        avatar_defs.append({"id": "av_manual", "name": "マイアバター", "images": blobs, "is_named": False})
        print(f"[solo] 手動指定の参照画像を読み込み: {len(blobs)} 枚")

    elif r2_client is not None:
        avatars_doc = r2_client.get_json(R2_AVATARS_KEY, {"avatars": []})
        raw_avatars = avatars_doc.get("avatars") if isinstance(avatars_doc, dict) else []
        if isinstance(raw_avatars, list) and raw_avatars:
            r2_cache_dir = ref_cache_dir / "r2_avatars"
            r2_cache_dir.mkdir(parents=True, exist_ok=True)
            for av in raw_avatars:
                if not isinstance(av, dict):
                    continue
                av_id = str(av.get("id") or "").strip()
                av_name = str(av.get("name") or "").strip()
                refs = av.get("refs") if isinstance(av.get("refs"), list) else []
                if not av_id or not av_name or not refs:
                    continue
                imgs: list[bytes] = []
                loaded_refs: list[str] = []
                for ref_id in refs[:3]:
                    ref_id_str = str(ref_id).strip()
                    if not ref_id_str:
                        continue
                    local_ref = r2_cache_dir / f"{ref_id_str}.jpg"
                    raw_bytes = None
                    if local_ref.is_file():
                        raw_bytes = local_ref.read_bytes()
                    else:
                        try:
                            raw_bytes = r2_client.get_bytes(f"{R2_AVATAR_IMG_PREFIX}{ref_id_str}.jpg")
                            if raw_bytes:
                                local_ref.write_bytes(raw_bytes)
                        except Exception as e:
                            print(f"  [solo] R2顔参照画像の取得失敗 ({ref_id_str}): {e}")
                    if raw_bytes:
                        imgs.append(raw_bytes)
                        loaded_refs.append(ref_id_str)
                if imgs:
                    avatar_defs.append({
                        "id": av_id,
                        "name": av_name,
                        "images": imgs,
                        "is_named": True,
                    })
                    sig_parts.append(f"{av_id}:{'+'.join(sorted(loaded_refs))}")
            if avatar_defs:
                names_str = ", ".join(f"{a['name']}({len(a['images'])}枚)" for a in avatar_defs)
                print(f"[solo] R2登録済みマイアバターを使用: {len(avatar_defs)} 体 [{names_str}]")

    if not avatar_defs:
        ref_blobs: list[bytes] = []
        ref_cache_dir.mkdir(parents=True, exist_ok=True)
        pinned_file = ref_cache_dir / "auto_refs.json"
        pinned_ids: list[str] = []
        if pinned_file.is_file():
            try:
                loaded = json.loads(pinned_file.read_text(encoding="utf-8"))
                if isinstance(loaded.get("tweet_ids"), list):
                    pinned_ids = [str(x) for x in loaded["tweet_ids"] if x]
            except Exception:
                pinned_ids = []

        if pinned_ids and all((ref_cache_dir / f"{tid}.jpg").is_file() for tid in pinned_ids):
            for tid in pinned_ids:
                ref_blobs.append((ref_cache_dir / f"{tid}.jpg").read_bytes())
                sig_parts.append(tid)
            print(f"[solo] 固定キャッシュ済みの参照画像を使用: {len(ref_blobs)} 枚")
        else:
            sorted_arch = sorted(archive_items, key=lambda x: x.get("created_at", ""), reverse=True)
            session = requests.Session()
            for item in sorted_arch:
                if len(ref_blobs) >= auto_count:
                    break
                tid = str(item.get("tweet_id") or "")
                if not tid:
                    continue
                cached_file = ref_cache_dir / f"{tid}.jpg"
                try:
                    if cached_file.is_file():
                        raw = cached_file.read_bytes()
                    else:
                        r = session.get(f"{site_url}/api/image/{tid}", timeout=30)
                        ct = (r.headers.get("Content-Type") or "").lower()
                        if not r.ok or "svg" in ct or not ct.startswith("image/"):
                            continue
                        img = _load_normalized_image(io.BytesIO(r.content))
                        raw = encode_thumbnail_jpeg(img)
                        cached_file.write_bytes(raw)
                    ref_blobs.append(raw)
                    sig_parts.append(tid)
                except Exception as e:
                    print(f"  [solo] 参照画像取得スキップ ({tid}): {type(e).__name__}: {e}")
            if sig_parts:
                save_json_cache(pinned_file, {"tweet_ids": sig_parts})
            print(f"[solo] アーカイブ最新投稿から参照画像を自動取得・固定: {len(ref_blobs)} 枚")

        if ref_blobs:
            avatar_defs.append({"id": "default", "name": "マイアバター", "images": ref_blobs, "is_named": False})

    if not avatar_defs:
        raise RuntimeError("参照画像を用意できませんでした。管理画面の「アバター登録」または --ref-image で指定してください。")

    ref_sig = hashlib.sha256(",".join(sorted(sig_parts)).encode("utf-8")).hexdigest()[:12]
    return avatar_defs, ref_sig


def _normalize_avatar_defs(refs_or_defs) -> list[dict]:
    """list[bytes] (旧形式) と list[dict] (複数アバター形式) の両方を統一形式に正規化"""
    if not refs_or_defs:
        return []
    if isinstance(refs_or_defs[0], (bytes, bytearray)):
        return [{"id": "default", "name": "マイアバター", "images": list(refs_or_defs), "is_named": False}]
    return list(refs_or_defs)


class GeminiSoloClassifier:
    """Gemini REST API を使って候補画像が登録マイアバターのソロかどうか（＋どのアバターか）をバッチ判定する"""

    def __init__(self, api_key: str, model: str = DEFAULT_GEMINI_MODEL, max_retries: int = 3):
        self.api_key = api_key
        self.model = model
        self.max_retries = max_retries
        self.session = requests.Session()
        self.session.headers.update({
            "x-goog-api-key": api_key,
            "Content-Type": "application/json",
        })

    def classify_batch(
        self,
        avatar_defs_or_bytes,
        batch: list[tuple[str, bytes]],
    ) -> dict[str, dict]:
        avatar_defs = _normalize_avatar_defs(avatar_defs_or_bytes)
        avatar_map = {a["id"]: a for a in avatar_defs}
        single_avatar_id = avatar_defs[0]["id"] if len(avatar_defs) == 1 else ""

        parts: list[dict] = [{"text": SOLO_PROMPT}]

        for av in avatar_defs:
            imgs = av.get("images") or []
            for idx, ref_bytes in enumerate(imgs, 1):
                parts.append({
                    "text": f"AVATAR id={av['id']} name={av['name']} の顔参照画像 ({idx}/{len(imgs)}):"
                })
                parts.append({
                    "inlineData": {
                        "mimeType": "image/jpeg",
                        "data": base64.b64encode(ref_bytes).decode("ascii"),
                    }
                })

        for cid, cand_bytes in batch:
            parts.append({"text": f"CANDIDATE id={cid}:"})
            parts.append({
                "inlineData": {
                    "mimeType": "image/jpeg",
                    "data": base64.b64encode(cand_bytes).decode("ascii"),
                }
            })

        payload = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {
                "temperature": 0,
                "responseMimeType": "application/json",
                "responseSchema": SOLO_RESPONSE_SCHEMA,
            },
        }
        url = f"{GEMINI_API_BASE}/{self.model}:generateContent"

        resp = None
        for attempt in range(self.max_retries + 1):
            resp = self.session.post(url, json=payload, timeout=90)
            if resp.status_code in (429, 503) and attempt < self.max_retries:
                retry_after = resp.headers.get("Retry-After")
                try:
                    wait_sec = float(retry_after) if retry_after else 10.0 * (2 ** attempt)
                except ValueError:
                    wait_sec = 10.0 * (2 ** attempt)
                wait_sec = min(max(wait_sec, 5.0), 60.0)
                print(f"  [solo] レート制限 ({resp.status_code}) -> {wait_sec:.0f}秒待機して再試行...")
                time.sleep(wait_sec)
                continue
            break

        if resp is None or not resp.ok:
            status = resp.status_code if resp is not None else "N/A"
            body = resp.text[:300] if resp is not None else ""
            raise RuntimeError(f"Gemini API エラー (HTTP {status}): {body}")

        data = resp.json()
        candidates = data.get("candidates") or []
        if not candidates:
            raise RuntimeError(f"Gemini API レスポンスに candidates がありません: {str(data)[:200]}")

        text_parts = [
            p.get("text", "")
            for p in (candidates[0].get("content") or {}).get("parts") or []
            if isinstance(p, dict) and p.get("text")
        ]
        raw_json = "".join(text_parts).strip()
        parsed = json.loads(raw_json)
        if not isinstance(parsed, list):
            raise RuntimeError(f"Gemini API の JSON が配列ではありません: {raw_json[:200]}")

        valid_ids = {cid for cid, _ in batch}
        results: dict[str, dict] = {}
        for row in parsed:
            if not isinstance(row, dict):
                continue
            cid = str(row.get("id") or "")
            if cid not in valid_ids:
                continue
            avatar_count = int(row.get("avatar_count", 0))
            raw_matched_id = str(row.get("matched_avatar_id") or "").strip()
            raw_matches_self = bool(row.get("matches_self", False))

            matched_id = raw_matched_id if raw_matched_id in avatar_map else ""
            if not matched_id and raw_matches_self and single_avatar_id:
                matched_id = single_avatar_id

            matches_self = bool(matched_id)
            is_solo_self = bool(row.get("is_solo_self", False)) and avatar_count == 1 and matches_self
            matched_av = avatar_map.get(matched_id)
            avatar_name = matched_av["name"] if (matched_av and matched_av.get("is_named")) else ""
            exported_av_id = matched_id if (matched_av and matched_av.get("is_named")) else ""

            results[cid] = {
                "avatar_count": avatar_count,
                "matches_self": matches_self,
                "is_solo_self": is_solo_self,
                "avatar_id": exported_av_id,
                "avatar_name": avatar_name,
                "reason": str(row.get("reason") or "")[:40],
            }
        return results


def filter_solo_self_candidates(
    unposted: list[dict],
    classifier: GeminiSoloClassifier,
    ref_images,
    ref_sig: str,
    model: str,
    cache_path: Path,
    batch_size: int = 4,
    recheck: bool = False,
) -> tuple[list[dict], list[dict]]:
    """
    未投稿候補から「登録マイアバターのソロ写真」だけを抽出し、アバター名も付与する。
    戻り値: (本人ソロ採用リスト, 除外リスト)
    """
    avatar_defs = _normalize_avatar_defs(ref_images)
    named_map = {a["id"]: a["name"] for a in avatar_defs if a.get("is_named")}
    cache = {} if recheck else load_json_cache(cache_path)

    def _cache_key(cid: str) -> str:
        return f"{cid}:{model}:{ref_sig}"

    pending: list[dict] = []
    cached_hits = 0
    for item in unposted:
        ck = _cache_key(item["id"])
        if ck in cache:
            cached_hits += 1
        else:
            pending.append(item)

    print(
        f"[solo] 判定対象 {len(unposted)} 枚 (キャッシュ済: {cached_hits} 枚 / 新規API判定: {len(pending)} 枚, "
        f"model={model}, batch={batch_size})"
    )

    step = max(1, batch_size)
    for start in range(0, len(pending), step):
        chunk = pending[start : start + step]
        batch_payload: list[tuple[str, bytes]] = []
        for item in chunk:
            try:
                img = _load_normalized_image(item["abs_path"])
                batch_payload.append((item["id"], encode_thumbnail_jpeg(img)))
            except Exception as e:
                print(f"  [solo] 画像読み込み失敗 ({item['filename']}): {type(e).__name__}: {e}")

        if not batch_payload:
            continue

        batch_no = start // step + 1
        total_batches = (len(pending) + step - 1) // step
        print(f"  [solo] Gemini 判定中... ({batch_no}/{total_batches}: {len(batch_payload)} 枚)")

        batch_results = classifier.classify_batch(avatar_defs, batch_payload)
        for cid, _ in batch_payload:
            if cid in batch_results:
                cache[_cache_key(cid)] = batch_results[cid]
            else:
                print(f"  [solo] 警告: レスポンスに {cid} が含まれませんでした（未キャッシュのまま除外）")

        save_json_cache(cache_path, cache)
        if start + step < len(pending):
            time.sleep(1.0)

    solo_passed: list[dict] = []
    solo_excluded: list[dict] = []
    for item in unposted:
        res = cache.get(_cache_key(item["id"]))
        if res:
            item["solo_result"] = res
            av_id = res.get("avatar_id") or ""
            av_name = named_map.get(av_id) or res.get("avatar_name") or ""
            if res.get("is_solo_self"):
                if av_id and av_name:
                    item["avatar_id"] = av_id
                    item["avatar_name"] = av_name
                else:
                    item.pop("avatar_id", None)
                    item.pop("avatar_name", None)
                solo_passed.append(item)
            else:
                solo_excluded.append(item)
        else:
            item["solo_result"] = {
                "avatar_count": -1,
                "matches_self": False,
                "is_solo_self": False,
                "reason": "判定取得失敗",
            }
            solo_excluded.append(item)

    return solo_passed, solo_excluded


def classify_recent_archive_avatars(
    archive_items: list[dict],
    site_url: str,
    classifier: GeminiSoloClassifier,
    avatar_defs: list[dict],
    ref_sig: str,
    model: str,
    cache_path: Path,
    img_cache_dir: Path,
    recent_limit: int = 14,
    batch_size: int = 4,
) -> dict[str, dict]:
    """
    管理画面上部の「直近のおはつい」ストリップ用に、最新 recent_limit 件の投稿が
    どの登録マイアバターだったかを判定・永続キャッシュする（アバター登録時のみ動作）。
    """
    named_avatars = [a for a in avatar_defs if a.get("is_named")]
    if not named_avatars:
        return {}
    named_map = {a["id"]: a["name"] for a in named_avatars}

    sorted_arch = sorted(archive_items, key=lambda x: x.get("created_at", ""), reverse=True)[:recent_limit]
    cache = load_json_cache(cache_path)
    img_cache_dir.mkdir(parents=True, exist_ok=True)

    def _ck(tid: str) -> str:
        return f"{tid}:{model}:{ref_sig}"

    pending_tweets: list[tuple[str, bytes]] = []
    session = requests.Session()
    for item in sorted_arch:
        tid = str(item.get("tweet_id") or "")
        if not tid or _ck(tid) in cache:
            continue
        cached_jpg = img_cache_dir / f"{tid}.jpg"
        try:
            if cached_jpg.is_file():
                raw = cached_jpg.read_bytes()
            else:
                r = session.get(f"{site_url}/api/image/{tid}", timeout=30)
                ct = (r.headers.get("Content-Type") or "").lower()
                if not r.ok or "svg" in ct or not ct.startswith("image/"):
                    continue
                img = _load_normalized_image(io.BytesIO(r.content))
                raw = encode_thumbnail_jpeg(img)
                cached_jpg.write_bytes(raw)
            pending_tweets.append((tid, raw))
        except Exception as e:
            print(f"  [solo] 直近投稿画像の取得スキップ ({tid}): {e}")

    if pending_tweets:
        print(f"[solo] 直近おはつい {len(pending_tweets)} 件のアバター種別を判定中...")
        step = max(1, batch_size)
        for start in range(0, len(pending_tweets), step):
            chunk = pending_tweets[start : start + step]
            batch_res = classifier.classify_batch(named_avatars, chunk)
            for tid, _ in chunk:
                if tid in batch_res:
                    cache[_ck(tid)] = batch_res[tid]
            save_json_cache(cache_path, cache)
            if start + step < len(pending_tweets):
                time.sleep(1.0)

    out: dict[str, dict] = {}
    for item in sorted_arch:
        tid = str(item.get("tweet_id") or "")
        res = cache.get(_ck(tid))
        if not res:
            continue
        av_id = res.get("avatar_id") or ""
        av_name = named_map.get(av_id) or res.get("avatar_name") or ""
        if av_id and av_name:
            out[tid] = {"avatar_id": av_id, "avatar_name": av_name}
    return out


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
    avatar_defs: list[dict] | None = None,
    recent_tweet_avatars: dict[str, dict] | None = None,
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
            # ローカルのファイル名・撮影日時・ワールド名・類似投稿警告が更新されていれば反映
            reused["filename"] = Path(item["filename"]).stem + ".jpg"
            reused["original_filename"] = item["filename"]
            reused["taken_at"] = item["taken_at"]
            if item.get("world_name"):
                reused["world_name"] = item["world_name"]
            else:
                reused.pop("world_name", None)
            if item.get("similar_posted"):
                reused["similar_posted"] = item["similar_posted"]
            else:
                reused.pop("similar_posted", None)
            if item.get("avatar_id") and item.get("avatar_name"):
                reused["avatar_id"] = item["avatar_id"]
                reused["avatar_name"] = item["avatar_name"]
            else:
                reused.pop("avatar_id", None)
                reused.pop("avatar_name", None)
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
        entry_meta = {
            "id": cid,
            "filename": download_name,
            "original_filename": item["filename"],
            "taken_at": item["taken_at"],
            "width": item["width"],
            "height": item["height"],
            "full_bytes": len(full_bytes),
            "thumb_bytes": len(thumb_bytes),
            "uploaded_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        if item.get("world_name"):
            entry_meta["world_name"] = item["world_name"]
        if item.get("similar_posted"):
            entry_meta["similar_posted"] = item["similar_posted"]
        if item.get("avatar_id") and item.get("avatar_name"):
            entry_meta["avatar_id"] = item["avatar_id"]
            entry_meta["avatar_name"] = item["avatar_name"]
        new_manifest_items.append(entry_meta)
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

    # manifest.json を 1 ファイル更新（登録アバター一覧・直近投稿アバター分類も同梱して 1 GET で返せるようにする）
    named_avatars_meta = [
        {"id": a["id"], "name": a["name"]}
        for a in (avatar_defs or [])
        if a.get("is_named") and a.get("id") and a.get("name")
    ]
    manifest_payload = {
        "updated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "total_bytes": total_bytes,
        "count": len(new_manifest_items),
        "avatars": named_avatars_meta,
        "recent_tweet_avatars": recent_tweet_avatars or {},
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


# ──────────────────────────────────────
# フォルダ監視 (--watch) — 軽量スキャン + デバウンス + 定期アーカイブ掃除
# ──────────────────────────────────────


def snapshot_photo_dir(photo_dir: Path, recursive: bool = False) -> dict[str, tuple[int, int]]:
    """
    画像ファイルの {相対パス: (mtime_ns, size)} スナップショットを高速に取得する。
    月跨ぎの新規サブフォルダ（例: 2027-01/）も自動で追従する。
    """
    if not photo_dir.is_dir():
        return {}
    snap: dict[str, tuple[int, int]] = {}
    iterator = photo_dir.rglob("*") if recursive else photo_dir.iterdir()
    for p in iterator:
        try:
            if not p.is_file() or p.is_symlink():
                continue
            if p.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            st = p.stat()
            snap[str(p.relative_to(photo_dir))] = (st.st_mtime_ns, st.st_size)
        except OSError:
            continue
    return snap


def diff_snapshots(
    old: dict[str, tuple[int, int]],
    new: dict[str, tuple[int, int]],
) -> tuple[int, int, int]:
    """(追加数, 削除数, 更新数) を返す"""
    old_keys = set(old.keys())
    new_keys = set(new.keys())
    added = len(new_keys - old_keys)
    removed = len(old_keys - new_keys)
    modified = sum(1 for k in (old_keys & new_keys) if old[k] != new[k])
    return added, removed, modified


class WatchController:
    """
    --watch のデバウンス＆定期アーカイブ確認を管理するステートマシン（単体テスト可能）。
    """

    def __init__(
        self,
        initial_snapshot: dict[str, tuple[int, int]],
        debounce_sec: float = 30.0,
        archive_interval_sec: float = 10800.0,
        retry_backoff_sec: float = 60.0,
        now_mono: float = 0.0,
    ):
        self.observed_snapshot = dict(initial_snapshot)
        self.debounce_sec = max(0.0, debounce_sec)
        self.archive_interval_sec = max(0.0, archive_interval_sec)
        self.retry_backoff_sec = max(5.0, retry_backoff_sec)

        self.dirty = False
        self.last_change_mono = now_mono
        self.last_sync_mono = now_mono
        self.next_retry_mono = 0.0

    def step(self, current_snapshot: dict[str, tuple[int, int]], now_mono: float) -> tuple[str | None, tuple[int, int, int]]:
        """
        1ティック評価し、実行すべきトリガー理由を返す:
          - ("change", (added, removed, modified)) -> ファイル変化がデバウンス完了した
          - ("archive", (0, 0, 0))                 -> 定期アーカイブ掃除の時刻になった
          - (None, diff)                           -> 待機中（diff が非ゼロなら新規変化検知）
        """
        diff = (0, 0, 0)
        if current_snapshot != self.observed_snapshot:
            diff = diff_snapshots(self.observed_snapshot, current_snapshot)
            self.observed_snapshot = dict(current_snapshot)
            self.dirty = True
            self.last_change_mono = now_mono
            self.next_retry_mono = 0.0

        if self.dirty:
            if now_mono >= self.next_retry_mono and (now_mono - self.last_change_mono) >= self.debounce_sec:
                return "change", diff
            return None, diff

        if self.archive_interval_sec > 0 and (now_mono - self.last_sync_mono) >= self.archive_interval_sec:
            return "archive", diff

        return None, diff

    def mark_success(self, now_mono: float):
        self.dirty = False
        self.last_sync_mono = now_mono
        self.next_retry_mono = 0.0

    def mark_failure(self, now_mono: float):
        # 失敗時は dirty を維持してリトライ（フォルダ変化を見落とさない）
        self.dirty = True
        self.next_retry_mono = now_mono + self.retry_backoff_sec


def _now_jst_str() -> str:
    return datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")


def run_sync_cycle(
    args,
    photo_dir: Path,
    site_url: str,
    gemini_model: str,
    r2_bucket: str,
    cache_dir: Path,
    r2_client: R2RestClient | None = None,
    do_sync: bool = False,
) -> R2RestClient | None:
    """1回分の照合・（任意でソロ判定）・（任意でR2同期）を実行する"""
    archive_items = sync_archive_hashes(
        site_url=site_url,
        cache_path=cache_dir / "archive_hashes.json",
        recent_days=args.recent_days,
    )
    local_items = scan_local_photos(
        photo_dir=photo_dir,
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

    # CF_API_TOKEN があれば R2 クライアントを先に用意（Web管理画面で登録した顔参照の読み込みにも利用）
    api_token = os.environ.get("CF_API_TOKEN", "").strip()
    if r2_client is None and api_token:
        try:
            r2_client = R2RestClient(
                api_token=api_token,
                account_id=os.environ.get("CF_ACCOUNT_ID", "").strip() or None,
                bucket=r2_bucket,
            )
            print(f"[R2] 接続完了 (account={r2_client.account_id[:8]}..., bucket={r2_client.bucket})")
        except Exception as e:
            if do_sync:
                raise
            print(f"[R2] 参照読み込み用の接続スキップ: {e}")

    solo_excluded: list[dict] = []
    avatar_defs: list[dict] = []
    recent_tweet_avatars: dict[str, dict] = {}
    if args.solo_only:
        gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not gemini_key:
            raise RuntimeError(
                "--solo-only を使うには環境変数 GEMINI_API_KEY の設定が必要です "
                "(https://aistudio.google.com/apikey)"
            )

        avatar_defs, ref_sig = load_avatar_references(
            ref_paths=args.ref_image,
            r2_client=r2_client,
            site_url=site_url,
            archive_items=archive_items,
            ref_cache_dir=cache_dir / "ref_images",
        )
        classifier = GeminiSoloClassifier(api_key=gemini_key, model=gemini_model)
        if unposted:
            unposted, solo_excluded = filter_solo_self_candidates(
                unposted=unposted,
                classifier=classifier,
                ref_images=avatar_defs,
                ref_sig=ref_sig,
                model=gemini_model,
                cache_path=cache_dir / "solo_cache.json",
                batch_size=args.solo_batch_size,
                recheck=args.recheck_solo,
            )
            print(f"=== ソロ判定結果 (Gemini: {gemini_model}) ===")
            print(f"本人ソロ採用: {len(unposted)} 枚 | ソロ判定除外: {len(solo_excluded)} 枚")

        # 名前付きアバターが登録されていれば、直近投稿14件もどのアバターか判定（永続キャッシュ済）
        recent_tweet_avatars = classify_recent_archive_avatars(
            archive_items=archive_items,
            site_url=site_url,
            classifier=classifier,
            avatar_defs=avatar_defs,
            ref_sig=ref_sig,
            model=gemini_model,
            cache_path=cache_dir / "recent_tweet_avatars_cache.json",
            img_cache_dir=cache_dir / "recent_tweet_imgs",
            recent_limit=14,
            batch_size=args.solo_batch_size,
        )

    # 未投稿候補に対して「既に似た構図を上げているかも？」を判定（視覚構図相関 + ワールド/時間差 + ハッシュ準一致）
    similar_count = 0
    for item in unposted:
        sim = find_similar_posted(
            item=item,
            posted_local_items=posted,
            archive_items=archive_items,
            ncc_min=args.similar_ncc_min,
        )
        item["similar_posted"] = sim
        if sim:
            similar_count += 1
    if similar_count:
        print(f"[similar] 類似投稿あり警告: {similar_count} / {len(unposted)} 枚")

    if not do_sync:
        print("\n--- 投稿済みと判定された画像 ---")
        for item in posted[:30]:
            m = item["best_match"]
            print(
                f"  [済] {item['filename']} -> tweet {m['tweet_id']} ({m['created_at'][:10]}) "
                f"[p={m['phash_dist']}, d={m['dhash_dist']}]"
            )
        if len(posted) > 30:
            print(f"  ... 他 {len(posted) - 30} 枚")

        header = "--- 未投稿・本人ソロ候補 ---" if args.solo_only else "--- 未投稿候補（最も近い過去画像との距離も参考表示） ---"
        print(f"\n{header}")
        for item in unposted[:30]:
            m = item["best_match"]
            near = f"最近傍: {m['created_at'][:10]} [p={m['phash_dist']}, d={m['dhash_dist']}]" if m else "アーカイブなし"
            sr = item.get("solo_result")
            av_tag = f" [👤{item['avatar_name']}]" if item.get("avatar_name") else ""
            solo_info = f" | 判定: {sr['reason']}{av_tag}" if sr else ""
            sim = item.get("similar_posted")
            sim_info = f" | ⚠️ 既に上げているかも: {sim['created_at'][:10]} ({sim['reason']})" if sim else ""
            tag = "[類似⚠️]" if sim else "[未]"
            print(f"  {tag} {item['filename']} ({item['width']}x{item['height']}) | {near}{solo_info}{sim_info}")
        if len(unposted) > 30:
            print(f"  ... 他 {len(unposted) - 30} 枚")

        if solo_excluded:
            print("\n--- ソロ判定で除外された未投稿画像 ---")
            for item in solo_excluded[:30]:
                sr = item.get("solo_result") or {}
                print(
                    f"  [除外] {item['filename']} | 人数={sr.get('avatar_count', '?')}, "
                    f"本人={sr.get('matches_self', '?')} | 理由: {sr.get('reason', '')}"
                )
            if len(solo_excluded) > 30:
                print(f"  ... 他 {len(solo_excluded) - 30} 枚")
        return r2_client

    if r2_client is None:
        if not api_token:
            raise RuntimeError("環境変数 CF_API_TOKEN が未設定です")
        r2_client = R2RestClient(
            api_token=api_token,
            account_id=os.environ.get("CF_ACCOUNT_ID", "").strip() or None,
            bucket=r2_bucket,
        )
        print(f"[R2] 接続完了 (account={r2_client.account_id[:8]}..., bucket={r2_client.bucket})")

    sync_to_r2(
        unposted=unposted,
        r2=r2_client,
        max_candidates=args.max_candidates,
        max_total_mb=args.max_total_mb,
        jpeg_quality=args.jpeg_quality,
        include_dismissed=args.include_dismissed,
        avatar_defs=avatar_defs,
        recent_tweet_avatars=recent_tweet_avatars,
    )
    return r2_client


def watch_folder(
    args,
    photo_dir: Path,
    site_url: str,
    gemini_model: str,
    r2_bucket: str,
    cache_dir: Path,
):
    """フォルダを常時監視し、新着撮影時はデバウンス後に即同期、定時でアーカイブ掃除する"""
    stop_flag = False

    def _handle_stop(signum, _frame):
        nonlocal stop_flag
        print(f"\n[watch] シグナル {signum} を受信しました。安全に終了します...", flush=True)
        stop_flag = True

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    # 起動時に必須設定の存在だけ事前検証
    if not os.environ.get("CF_API_TOKEN", "").strip():
        print("エラー: 環境変数 CF_API_TOKEN が未設定です", flush=True)
        sys.exit(1)
    if args.solo_only and not os.environ.get("GEMINI_API_KEY", "").strip():
        print("エラー: --solo-only を使うには環境変数 GEMINI_API_KEY の設定が必要です", flush=True)
        sys.exit(1)

    print(
        f"[watch] {_now_jst_str()} 監視開始: {photo_dir} "
        f"(recursive={args.recursive}, solo_only={args.solo_only}, "
        f"interval={args.watch_interval}s, debounce={args.watch_debounce}s, "
        f"archive_check={args.watch_archive_interval}s)",
        flush=True,
    )

    r2_client: R2RestClient | None = None
    initial_snap = snapshot_photo_dir(photo_dir, recursive=args.recursive)
    controller = WatchController(
        initial_snapshot=initial_snap,
        debounce_sec=args.watch_debounce,
        archive_interval_sec=args.watch_archive_interval,
        now_mono=time.monotonic(),
    )

    # 起動時に1回だけ差分同期を実行（停止中に撮った写真や投稿済み分を反映）
    last_avatars_updated_at: str | None = None
    last_avatars_poll_mono = time.monotonic()
    avatar_poll_interval = 60.0  # Web管理画面からのアバター登録/更新を1分以内に自動検知

    try:
        print(f"[watch] {_now_jst_str()} 起動時チェックを実行...", flush=True)
        r2_client = run_sync_cycle(
            args, photo_dir, site_url, gemini_model, r2_bucket, cache_dir,
            r2_client=r2_client, do_sync=True,
        )
        if r2_client is not None:
            last_avatars_updated_at = (r2_client.get_json(R2_AVATARS_KEY, {}) or {}).get("updated_at")
        controller.mark_success(time.monotonic())
        print(f"[watch] {_now_jst_str()} 待機中（新しい写真・アバター設定更新を監視しています）", flush=True)
    except Exception as e:
        print(f"[watch] {_now_jst_str()} 起動時同期エラー（後ほど自動再試行）: {type(e).__name__}: {e}", flush=True)
        controller.mark_failure(time.monotonic())

    poll_interval = max(1.0, float(args.watch_interval))
    while not stop_flag:
        time.sleep(poll_interval)
        if stop_flag:
            break

        now_mono = time.monotonic()
        current_snap = snapshot_photo_dir(photo_dir, recursive=args.recursive)
        trigger, (added, removed, modified) = controller.step(current_snap, now_mono)

        if added or removed or modified:
            print(
                f"[watch] {_now_jst_str()} フォルダ変化検知 (+{added} / -{removed} / ~{modified}) "
                f"-> {args.watch_debounce:.0f}秒落ち着いたら同期します",
                flush=True,
            )

        # Web管理画面でマイアバター登録が更新されたら即座に再判定＆同期する
        if trigger is None and args.solo_only and r2_client is not None and (now_mono - last_avatars_poll_mono) >= avatar_poll_interval:
            last_avatars_poll_mono = now_mono
            try:
                cur_av_updated = (r2_client.get_json(R2_AVATARS_KEY, {}) or {}).get("updated_at")
                if cur_av_updated != last_avatars_updated_at:
                    last_avatars_updated_at = cur_av_updated
                    trigger = "avatars"
            except Exception:
                pass

        if trigger is None:
            continue

        if trigger == "change":
            reason_label = "新着/変更写真の自動同期"
        elif trigger == "avatars":
            reason_label = "Web管理画面のアバター設定更新に伴う自動再判定"
        else:
            reason_label = "定期アーカイブ照合（投稿済み掃除）"
        print(f"\n[watch] {_now_jst_str()} {reason_label} を開始...", flush=True)
        try:
            r2_client = run_sync_cycle(
                args, photo_dir, site_url, gemini_model, r2_bucket, cache_dir,
                r2_client=r2_client, do_sync=True,
            )
            if r2_client is not None:
                last_avatars_updated_at = (r2_client.get_json(R2_AVATARS_KEY, {}) or {}).get("updated_at")
            controller.mark_success(time.monotonic())
            print(f"[watch] {_now_jst_str()} 完了。引き続き監視します。", flush=True)
        except Exception as e:
            print(f"[watch] {_now_jst_str()} 同期エラー（60秒後に自動再試行）: {type(e).__name__}: {e}", flush=True)
            controller.mark_failure(time.monotonic())

    print(f"[watch] {_now_jst_str()} 監視を終了しました。", flush=True)


def main():
    parser = argparse.ArgumentParser(description="おはつい未投稿候補 照合・R2同期スクリプト")
    parser.add_argument(
        "--env-file",
        default=str(DEFAULT_ENV_FILE),
        help=f"設定(.env)ファイルパス (既定: {DEFAULT_ENV_FILE})",
    )
    parser.add_argument(
        "--dir",
        default=None,
        help="ローカルの候補写真フォルダパス（省略時は環境変数/.env の OHATSUI_PHOTO_DIR を使用）",
    )
    parser.add_argument("--recursive", action="store_true", help="サブフォルダも再帰スキャンする")
    parser.add_argument("--site-url", default=None, help=f"おはついアーカイブURL (既定: {DEFAULT_SITE_URL})")
    parser.add_argument("--cache-dir", default=str(Path.home() / ".cache" / "ohatsui-candidates"), help="ハッシュキャッシュ保存先")
    parser.add_argument("--phash-max", type=int, default=10, help="pHash 一致判定しきい値 (既定: 10)")
    parser.add_argument("--dhash-max", type=int, default=10, help="dHash 一致判定しきい値 (既定: 10)")
    parser.add_argument(
        "--similar-ncc-min",
        type=float,
        default=0.84,
        help="「既に上げているかも？」警告を出す構図相関 (NCC) しきい値 (既定: 0.84)",
    )
    parser.add_argument("--recent-days", type=int, default=None, help="直近N日以内のみ照合（省略時は全件照合）")
    parser.add_argument("--max-candidates", type=int, default=200, help="R2 に置く未投稿候補の上限枚数 (既定: 200)")
    parser.add_argument("--max-total-mb", type=float, default=500.0, help="R2 候補合計サイズ上限 MB (既定: 500)")
    parser.add_argument("--jpeg-quality", type=int, default=92, help="フル画像 JPEG 品質 1-95 (既定: 92、解像度は維持)")
    parser.add_argument("--include-dismissed", action="store_true", help="管理画面で手動除外した候補も再度対象にする")
    parser.add_argument(
        "--solo-only",
        action="store_true",
        help="Gemini API (無料枠) を使い、参照画像と同一アバターのソロ写真だけに絞り込む (要 GEMINI_API_KEY)",
    )
    parser.add_argument(
        "--ref-image",
        action="append",
        default=[],
        help="本人アバターの参照画像パス（複数指定可。省略時はアーカイブ最新3枚を自動使用）",
    )
    parser.add_argument(
        "--gemini-model",
        default=None,
        help=f"ソロ判定に使う Gemini モデル (既定: {DEFAULT_GEMINI_MODEL})",
    )
    parser.add_argument(
        "--solo-batch-size",
        type=int,
        default=4,
        help="Gemini 1リクエストあたりまとめて判定する画像枚数 (既定: 4)",
    )
    parser.add_argument(
        "--recheck-solo",
        action="store_true",
        help="ソロ判定キャッシュを無視して全未投稿候補を再判定する",
    )
    parser.add_argument(
        "--watch-interval",
        type=float,
        default=5.0,
        help="--watch のフォルダ監視間隔・秒 (既定: 5)",
    )
    parser.add_argument(
        "--watch-debounce",
        type=float,
        default=30.0,
        help="--watch で最後の撮影から同期開始までの待機秒数 (既定: 30)",
    )
    parser.add_argument(
        "--watch-archive-interval",
        type=float,
        default=10800.0,
        help="--watch で変化なし時にアーカイブ掃除する間隔・秒 (既定: 10800 = 3時間, 0で無効)",
    )

    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="照合結果のみ表示（R2 への変更なし）")
    mode.add_argument("--sync", action="store_true", help="未投稿候補を R2 に同期")
    mode.add_argument("--watch", action="store_true", help="フォルダを常時監視し、新着撮影時に自動で判定＆R2同期")

    args = parser.parse_args()

    # .env 読み込み（明示的に設定済みの環境変数は上書きしない）
    env_path = Path(args.env_file).expanduser()
    if load_env_file(env_path):
        print(f"[config] 設定ファイル読み込み: {env_path}")

    photo_dir_str = args.dir or os.environ.get("OHATSUI_PHOTO_DIR", "").strip()
    if not photo_dir_str:
        print("エラー: --dir または OHATSUI_PHOTO_DIR（~/.config/ohatsui-candidates.env）を指定してください")
        sys.exit(1)

    photo_dir = Path(photo_dir_str).expanduser()
    site_url = (args.site_url or os.environ.get("OHATSUI_SITE_URL") or DEFAULT_SITE_URL).rstrip("/")
    gemini_model = args.gemini_model or os.environ.get("GEMINI_MODEL") or DEFAULT_GEMINI_MODEL
    r2_bucket = os.environ.get("OHATSUI_R2_BUCKET") or R2_BUCKET
    cache_dir = Path(args.cache_dir)

    if args.watch:
        watch_folder(args, photo_dir, site_url, gemini_model, r2_bucket, cache_dir)
        return

    try:
        run_sync_cycle(
            args, photo_dir, site_url, gemini_model, r2_bucket, cache_dir,
            do_sync=args.sync,
        )
    except RuntimeError as e:
        print(f"エラー: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()

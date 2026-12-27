#!/usr/bin/env python3
"""
投稿済みになった未投稿候補を外すスクリプト（GitHub Actions から毎時実行）

未投稿候補 (R2: candidates/) から投稿済みの画像を消すのは、これまで PC の
sync_candidates.py だけだった。PC が止まっている間に投稿した画像は候補に残り続けるので、
PC なしでも同じ掃除ができるようにする。

やること:
  1. /api/tweets から直近の画像付き投稿を取り、/api/image/:id をハッシュ化する
  2. /api/candidates の候補一覧を取り、各候補のサムネイルをハッシュ化する
  3. sync_candidates.py と同じ判定 (pHash + dHash) で投稿済みの候補を探す
  4. 投稿済みの候補を DELETE /api/candidates/:id で外す

計算したハッシュは --cache-file に保存し、次回は新しい候補・投稿のぶんだけ画像を取得する。

使い方:
  OHATSUI_PRUNE_SECRET=xxx python prune_posted_candidates.py --dry-run     # 判定結果の表示だけ
  OHATSUI_PRUNE_SECRET=xxx python prune_posted_candidates.py               # 実際に外す

GitHub Actions では --summary-only を付けて、候補と投稿の対応を公開ログに残さない。
"""

import argparse
import io
import json
import os
import re
import sys
import time
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync_candidates as sc  # noqa: E402

CANDIDATE_ID_RE = re.compile(r"^[a-f0-9]{16}$")
TWEET_ID_RE = re.compile(r"^\d+$")
CACHE_VERSION = 1
DEFAULT_RECENT_TWEETS = 30
DEFAULT_MAX_DELETE = 30


class SiteClient:
    """おはついアーカイブの API を呼ぶ（候補まわりは OHATSUI_PRUNE_SECRET の Bearer 認証）"""

    def __init__(self, site_url: str, secret: str, retries: int = 3, pause_sec: float = 0.05):
        self.site_url = site_url.rstrip("/")
        self.retries = max(1, retries)
        self.pause_sec = pause_sec
        self.auth = {"Authorization": f"Bearer {secret}"}
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": "ohatsui-prune-posted-candidates"})

    def _get(self, path: str, auth: bool = False, allow_404: bool = False):
        """GET する。通信エラーと 5xx は間を空けてやり直す"""
        last_error = None
        for attempt in range(self.retries):
            if attempt > 0:
                time.sleep(2.0 * attempt)
            try:
                resp = self.session.get(
                    f"{self.site_url}{path}",
                    headers=self.auth if auth else None,
                    allow_redirects=False, timeout=30,
                )
            except requests.RequestException as e:
                last_error = f"{type(e).__name__}: {e}"
                continue
            if resp.status_code >= 500:
                last_error = f"HTTP {resp.status_code}"
                continue
            if resp.status_code == 404 and allow_404:
                return None
            if not 200 <= resp.status_code < 300:
                raise RuntimeError(f"GET {path} が失敗しました (HTTP {resp.status_code})")
            return resp
        raise RuntimeError(f"GET {path} が失敗しました ({last_error})")

    def get_tweets(self) -> list[dict]:
        tweets = self._get("/api/tweets").json()
        if not isinstance(tweets, list):
            raise RuntimeError("/api/tweets のレスポンス形式が不正です")
        return tweets

    def get_tweet_image(self, tweet_id: str) -> bytes | None:
        """投稿画像を返す。画像がまだ無い投稿（プレースホルダー SVG）は None"""
        resp = self._get(f"/api/image/{tweet_id}")
        time.sleep(self.pause_sec)
        content_type = (resp.headers.get("Content-Type") or "").lower()
        if "svg" in content_type or not content_type.startswith("image/"):
            return None
        return resp.content

    def get_manifest(self) -> dict:
        manifest = self._get("/api/candidates", auth=True).json()
        if not isinstance(manifest, dict):
            raise RuntimeError("/api/candidates のレスポンス形式が不正です")
        return manifest

    def get_candidate_thumb(self, candidate_id: str) -> bytes | None:
        """候補のサムネイルを返す。R2 に実体が無ければ None"""
        resp = self._get(f"/api/candidates/{candidate_id}?variant=thumb", auth=True, allow_404=True)
        time.sleep(self.pause_sec)
        return resp.content if resp is not None else None

    def delete_candidate(self, candidate_id: str):
        resp = self.session.delete(
            f"{self.site_url}/api/candidates/{candidate_id}",
            headers=self.auth,
            allow_redirects=False, timeout=30,
        )
        if not 200 <= resp.status_code < 300:
            raise RuntimeError(f"HTTP {resp.status_code}")


def hash_image_bytes(data: bytes) -> dict:
    """画像のバイト列を sync_candidates.py と同じ pHash / dHash にする"""
    img = sc._load_normalized_image(io.BytesIO(data))
    phash, dhash = sc.compute_hashes(img)
    return {"phash": phash, "dhash": dhash}


def load_hash_cache(path: Path | None) -> dict:
    empty = {"version": CACHE_VERSION, "candidates": {}, "tweets": {}}
    if path is None or not path.is_file():
        return empty
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return empty
    if not isinstance(data, dict) or data.get("version") != CACHE_VERSION:
        return empty
    for kind in ("candidates", "tweets"):
        entries = data.get(kind)
        empty[kind] = {
            key: {"phash": val["phash"], "dhash": val["dhash"]}
            for key, val in (entries.items() if isinstance(entries, dict) else [])
            if isinstance(val, dict) and isinstance(val.get("phash"), str) and isinstance(val.get("dhash"), str)
        }
    return empty


def save_hash_cache(path: Path, cache: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(cache, ensure_ascii=False, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def find_posted_candidates(
    site,
    cache: dict,
    recent_tweets: int = DEFAULT_RECENT_TWEETS,
    phash_max: int = 10,
    dhash_max: int = 10,
    log=print,
) -> list[dict]:
    """
    直近の投稿と同じ画像の候補を返す。cache（load_hash_cache の形）はその場で更新し、
    いまの候補と照合対象の投稿のぶんだけ残す。

    戻り値: [{"id", "tweet_id", "created_at", "phash_dist", "dhash_dist"}]
    """
    manifest = site.get_manifest()
    candidate_ids = [
        str(item.get("id"))
        for item in manifest.get("items") or []
        if isinstance(item, dict) and CANDIDATE_ID_RE.match(str(item.get("id") or ""))
    ]

    tweets = []
    for t in site.get_tweets():
        tweet_id = str(t.get("id") or t.get("tweet_id") or "")
        if t.get("image_url") and TWEET_ID_RE.match(tweet_id):
            tweets.append({"tweet_id": tweet_id, "created_at": t.get("created_at") or ""})
    tweets.sort(key=lambda t: t["created_at"], reverse=True)
    tweets = tweets[: max(0, recent_tweets)]
    log(f"[prune] 未投稿候補 {len(candidate_ids)} 枚 / 照合する直近の投稿 {len(tweets)} 件")

    # 候補一覧・照合対象から外れたぶんのハッシュは捨てる
    keep_candidates = set(candidate_ids)
    keep_tweets = {t["tweet_id"] for t in tweets}
    cache["candidates"] = {k: v for k, v in cache["candidates"].items() if k in keep_candidates}
    cache["tweets"] = {k: v for k, v in cache["tweets"].items() if k in keep_tweets}
    if not candidate_ids or not tweets:
        return []

    new_tweets = 0
    for t in tweets:
        if t["tweet_id"] in cache["tweets"]:
            continue
        try:
            data = site.get_tweet_image(t["tweet_id"])
            if data is None:
                log(f"  [prune] 投稿 {t['tweet_id']} は画像がまだ無いため今回は照合しません")
                continue
            cache["tweets"][t["tweet_id"]] = hash_image_bytes(data)
            new_tweets += 1
        except Exception as e:
            log(f"  [prune] 投稿画像の取得/解析に失敗 ({t['tweet_id']}): {type(e).__name__}: {e}")

    archive_items = [{**t, **cache["tweets"][t["tweet_id"]]} for t in tweets if t["tweet_id"] in cache["tweets"]]
    if not archive_items:
        log("[prune] 照合できる投稿画像がありません")
        return []

    new_candidates = 0
    for candidate_id in candidate_ids:
        if candidate_id in cache["candidates"]:
            continue
        try:
            data = site.get_candidate_thumb(candidate_id)
            if data is None:
                log(f"  [prune] 候補 {candidate_id} のサムネイルが R2 にありません")
                continue
            cache["candidates"][candidate_id] = hash_image_bytes(data)
            new_candidates += 1
        except Exception as e:
            log(f"  [prune] 候補サムネイルの取得/解析に失敗 ({candidate_id}): {type(e).__name__}: {e}")
    log(f"[prune] 新しくハッシュを計算: 投稿 {new_tweets} 件 / 候補 {new_candidates} 枚")

    posted = []
    for candidate_id in candidate_ids:
        hashes = cache["candidates"].get(candidate_id)
        if not hashes:
            continue
        match = sc.find_best_archive_match(
            hashes["phash"], hashes["dhash"], archive_items, phash_max=phash_max, dhash_max=dhash_max
        )
        if match and match["matched"]:
            posted.append({
                "id": candidate_id,
                "tweet_id": match["tweet_id"],
                "created_at": match["created_at"],
                "phash_dist": match["phash_dist"],
                "dhash_dist": match["dhash_dist"],
            })
    return posted


def prune_posted_candidates(
    site,
    cache: dict,
    dry_run: bool = False,
    max_delete: int = DEFAULT_MAX_DELETE,
    recent_tweets: int = DEFAULT_RECENT_TWEETS,
    phash_max: int = 10,
    dhash_max: int = 10,
    log=print,
) -> dict:
    """
    投稿済みの候補を探して外す。
    戻り値: {"posted": [...], "deleted": [id], "failed": [id], "aborted": bool}
    """
    posted = find_posted_candidates(
        site, cache, recent_tweets=recent_tweets, phash_max=phash_max, dhash_max=dhash_max, log=log
    )
    result = {"posted": posted, "deleted": [], "failed": [], "aborted": False}

    for p in posted:
        log(
            f"  [prune] 投稿済み: 候補 {p['id']} = 投稿 {p['tweet_id']} ({p['created_at'][:10]}) "
            f"[p={p['phash_dist']}, d={p['dhash_dist']}]"
        )
    if not posted:
        log("[prune] 投稿済みの候補はありません")
        return result

    # 判定がおかしくなったときに候補をまとめて消してしまわないための歯止め
    if len(posted) > max_delete:
        log(
            f"[prune] 投稿済みと判定した候補が {len(posted)} 枚あり、上限 ({max_delete} 枚) を超えています。"
            "何も削除せずに終了します（意図どおりなら --max-delete を上げて再実行してください）"
        )
        result["aborted"] = True
        return result

    if dry_run:
        log(f"[prune] --dry-run のため削除しません（対象 {len(posted)} 枚）")
        return result

    # サーバーは manifest.json を読んで書き戻すので、1 件ずつ順番に送る
    for p in posted:
        try:
            site.delete_candidate(p["id"])
            result["deleted"].append(p["id"])
            cache["candidates"].pop(p["id"], None)
        except Exception as e:
            log(f"  [prune] 候補 {p['id']} の削除に失敗: {type(e).__name__}: {e}")
            result["failed"].append(p["id"])

    log(f"[prune] 投稿済みの候補を {len(result['deleted'])} 枚外しました（失敗 {len(result['failed'])} 枚）")
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="投稿済みになった未投稿候補を外す")
    parser.add_argument("--site-url", default=None, help=f"おはついアーカイブURL (既定: {sc.DEFAULT_SITE_URL})")
    parser.add_argument("--cache-file", default=None, help="計算済みハッシュの保存先 JSON（省略時は保存しない）")
    parser.add_argument(
        "--recent-tweets",
        type=int,
        default=DEFAULT_RECENT_TWEETS,
        help=f"照合する直近の画像付き投稿の件数 (既定: {DEFAULT_RECENT_TWEETS})",
    )
    parser.add_argument(
        "--max-delete",
        type=int,
        default=DEFAULT_MAX_DELETE,
        help=f"1 回の実行で外す候補の上限。超えたら何も削除せず失敗にする (既定: {DEFAULT_MAX_DELETE})",
    )
    parser.add_argument("--phash-max", type=int, default=10, help="pHash 一致判定しきい値 (既定: 10)")
    parser.add_argument("--dhash-max", type=int, default=10, help="dHash 一致判定しきい値 (既定: 10)")
    parser.add_argument("--dry-run", action="store_true", help="判定結果の表示だけ行い、削除しない")
    parser.add_argument("--summary-only", action="store_true", help="公開ログに件数と成否だけを表示する")
    args = parser.parse_args()

    secret = os.environ.get("OHATSUI_PRUNE_SECRET", "").strip()
    if not secret:
        print("エラー: 環境変数 OHATSUI_PRUNE_SECRET が未設定です")
        return 1

    site_url = (args.site_url or os.environ.get("OHATSUI_SITE_URL") or sc.DEFAULT_SITE_URL).rstrip("/")
    cache_path = Path(args.cache_file) if args.cache_file else None
    cache = load_hash_cache(cache_path)
    before = json.dumps(cache, sort_keys=True)

    try:
        result = prune_posted_candidates(
            SiteClient(site_url, secret),
            cache,
            dry_run=args.dry_run,
            max_delete=args.max_delete,
            recent_tweets=args.recent_tweets,
            phash_max=args.phash_max,
            dhash_max=args.dhash_max,
            log=(lambda _: None) if args.summary_only else print,
        )
    except (RuntimeError, requests.RequestException, ValueError) as e:
        print("候補の照合に失敗しました" if args.summary_only else f"エラー: {e}")
        return 1
    finally:
        # 途中で失敗しても、計算できたぶんのハッシュは次回に引き継ぐ
        cache_changed = json.dumps(cache, sort_keys=True) != before
        if cache_path is not None and cache_changed:
            save_hash_cache(cache_path, cache)
        github_output = os.environ.get("GITHUB_OUTPUT")
        if github_output:
            with open(github_output, "a", encoding="utf-8") as f:
                f.write(f"cache_changed={'true' if cache_changed else 'false'}\n")

    if args.summary_only:
        print(f"投稿済み {len(result['posted'])} 枚、削除 {len(result['deleted'])} 枚、失敗 {len(result['failed'])} 枚")
        if result["aborted"]:
            print("削除上限を超えたため中止しました")

    return 1 if (result["aborted"] or result["failed"]) else 0


if __name__ == "__main__":
    sys.exit(main())

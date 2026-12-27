#!/usr/bin/env python3
"""
prune_posted_candidates.py のユニットテスト
  - 直近の投稿と同じ画像の候補だけを外すこと
  - ハッシュのキャッシュで、2 回目以降は新しい候補・投稿の画像しか取得しないこと
  - 上限超過・dry-run・削除失敗のときの挙動

  python3 -m unittest ohatsui/test/test_prune_posted_candidates.py
"""

from contextlib import redirect_stdout
from unittest.mock import Mock, patch
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "collector"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import prune_posted_candidates as pp  # noqa: E402
import sync_candidates as sc  # noqa: E402
from test_sync_candidates import make_scene_image, simulate_color_grade_and_x_compress  # noqa: E402


def candidate_id(n: int) -> str:
    return f"{n:016x}"


def thumb_bytes(seed: int) -> bytes:
    """PC が R2 に置く候補サムネイル（長辺 480px の JPEG）"""
    return sc.encode_thumbnail_jpeg(make_scene_image(seed))


def tweet_image_bytes(seed: int) -> bytes:
    """/api/image/:id が返す投稿画像（X の 680px JPEG）"""
    buf = io.BytesIO()
    simulate_color_grade_and_x_compress(make_scene_image(seed)).save(buf, format="JPEG", quality=85)
    return buf.getvalue()


class FakeSite:
    """SiteClient のインメモリモック（取得・削除の呼び出しを記録）"""

    def __init__(self):
        self.tweets: list[dict] = []
        self.tweet_images: dict[str, bytes | None] = {}
        self.thumbs: dict[str, bytes] = {}
        self.fail_delete: set[str] = set()
        self.image_calls: list[str] = []
        self.thumb_calls: list[str] = []
        self.delete_calls: list[str] = []

    def add_tweet(self, tweet_id: str, day: int, seed: int | None):
        self.tweets.append({
            "id": tweet_id,
            "tweet_id": tweet_id,
            "created_at": f"2026-12-{day:02d}T00:30:00.000Z",
            "image_url": f"https://pbs.twimg.com/media/{tweet_id}.jpg",
        })
        self.tweet_images[tweet_id] = tweet_image_bytes(seed) if seed is not None else None

    def add_candidate(self, n: int, seed: int):
        self.thumbs[candidate_id(n)] = thumb_bytes(seed)

    def get_tweets(self):
        return list(self.tweets)

    def get_tweet_image(self, tweet_id):
        self.image_calls.append(tweet_id)
        return self.tweet_images.get(tweet_id)

    def get_manifest(self):
        return {"items": [{"id": cid, "filename": "secret-name.jpg"} for cid in self.thumbs]}

    def get_candidate_thumb(self, cid):
        self.thumb_calls.append(cid)
        return self.thumbs.get(cid)

    def delete_candidate(self, cid):
        self.delete_calls.append(cid)
        if cid in self.fail_delete:
            raise RuntimeError("HTTP 500")
        self.thumbs.pop(cid, None)


def empty_cache() -> dict:
    return pp.load_hash_cache(None)


def make_site() -> FakeSite:
    """投稿 4 件（うち 1 件は画像なし）と候補 4 枚（うち 2 枚が投稿済み）"""
    site = FakeSite()
    site.add_tweet("9001", 23, seed=1)
    site.add_tweet("9002", 21, seed=2)
    site.add_tweet("9003", 20, seed=None)  # 画像がまだ無い → プレースホルダー扱い
    site.add_tweet("9004", 19, seed=3)
    site.add_candidate(1, seed=1)  # 9001 で投稿済み
    site.add_candidate(2, seed=2)  # 9002 で投稿済み
    site.add_candidate(5, seed=5)  # 未投稿
    site.add_candidate(6, seed=6)  # 未投稿
    return site


class TestPublicJob(unittest.TestCase):
    def test_no_fallback_to_admin_key(self):
        with patch.dict(pp.os.environ, {'COLLECT_SECRET': 'fixture'}, clear=True), \
             patch.object(sys, 'argv', ['prune']), patch.object(pp, 'SiteClient') as client, \
             redirect_stdout(io.StringIO()):
            self.assertEqual(pp.main(), 1)
            client.assert_not_called()

    def test_summary_hides_ids_and_keeps_dry_run(self):
        site = make_site()
        output = io.StringIO()
        with patch.object(pp, 'SiteClient', return_value=site), \
             patch.dict(pp.os.environ, {'OHATSUI_PRUNE_SECRET': 'fixture'}, clear=True), \
             patch.object(sys, 'argv', ['prune', '--summary-only', '--dry-run']), redirect_stdout(output):
            self.assertEqual(pp.main(), 0)
        self.assertEqual(site.delete_calls, [])
        self.assertEqual(output.getvalue().strip(), '投稿済み 2 枚、削除 0 枚、失敗 0 枚')

    def test_redirects_are_not_successful_reads_or_deletions(self):
        site = pp.SiteClient('https://example.invalid', 'fixture')
        site.session = Mock()
        site.session.get.return_value.status_code = 302
        site.session.delete.return_value.status_code = 307
        with self.assertRaises(RuntimeError):
            site.get_manifest()
        with self.assertRaises(RuntimeError):
            site.delete_candidate(candidate_id(1))
        self.assertFalse(site.session.get.call_args.kwargs['allow_redirects'])
        self.assertFalse(site.session.delete.call_args.kwargs['allow_redirects'])


class TestPrunePostedCandidates(unittest.TestCase):
    def test_removes_only_posted_candidates(self):
        site = make_site()
        logs: list[str] = []
        result = pp.prune_posted_candidates(site, empty_cache(), log=logs.append)

        self.assertEqual(sorted(result["deleted"]), [candidate_id(1), candidate_id(2)])
        self.assertEqual(site.delete_calls, [candidate_id(1), candidate_id(2)])
        self.assertEqual(sorted(site.thumbs), [candidate_id(5), candidate_id(6)])
        self.assertEqual(result["failed"], [])
        self.assertFalse(result["aborted"])

        by_id = {p["id"]: p for p in result["posted"]}
        self.assertEqual(by_id[candidate_id(1)]["tweet_id"], "9001")
        self.assertEqual(by_id[candidate_id(2)]["tweet_id"], "9002")
        # Actions のログは公開されるので、候補のファイル名は出さない
        self.assertNotIn("secret-name", "\n".join(logs))

    def test_cache_skips_already_hashed_images(self):
        site = make_site()
        cache = empty_cache()
        pp.prune_posted_candidates(site, cache, log=lambda _msg: None)

        self.assertEqual(sorted(site.image_calls), ["9001", "9002", "9003", "9004"])
        self.assertEqual(len(site.thumb_calls), 4)
        # 画像が無い投稿はキャッシュしない / 外した候補のハッシュは残さない
        self.assertEqual(sorted(cache["tweets"]), ["9001", "9002", "9004"])
        self.assertEqual(sorted(cache["candidates"]), [candidate_id(5), candidate_id(6)])

        # 2 回目: 変化なし → 画像が無かった投稿だけ取り直し、候補は取得しない
        site.image_calls.clear()
        site.thumb_calls.clear()
        result = pp.prune_posted_candidates(site, cache, log=lambda _msg: None)
        self.assertEqual(result["posted"], [])
        self.assertEqual(site.image_calls, ["9003"])
        self.assertEqual(site.thumb_calls, [])

        # 3 回目: 候補 5 を投稿 → 新しい投稿の画像だけ取得して候補 5 を外す
        site.add_tweet("9005", 24, seed=5)
        site.image_calls.clear()
        result = pp.prune_posted_candidates(site, cache, log=lambda _msg: None)
        self.assertEqual(sorted(site.image_calls), ["9003", "9005"])
        self.assertEqual(site.thumb_calls, [])
        self.assertEqual(result["deleted"], [candidate_id(5)])
        self.assertEqual(sorted(site.thumbs), [candidate_id(6)])

    def test_cache_file_roundtrip(self):
        site = make_site()
        cache = empty_cache()
        pp.prune_posted_candidates(site, cache, dry_run=True, log=lambda _msg: None)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nested" / "hashes.json"
            pp.save_hash_cache(path, cache)
            self.assertEqual(pp.load_hash_cache(path), cache)

            path.write_text(json.dumps({"version": 999, "candidates": {"x": {}}}), encoding="utf-8")
            self.assertEqual(pp.load_hash_cache(path), empty_cache())
            path.write_text("{broken", encoding="utf-8")
            self.assertEqual(pp.load_hash_cache(path), empty_cache())

    def test_dry_run_deletes_nothing(self):
        site = make_site()
        result = pp.prune_posted_candidates(site, empty_cache(), dry_run=True, log=lambda _msg: None)
        self.assertEqual(len(result["posted"]), 2)
        self.assertEqual(site.delete_calls, [])
        self.assertEqual(len(site.thumbs), 4)

    def test_aborts_without_deleting_when_over_limit(self):
        site = make_site()
        result = pp.prune_posted_candidates(site, empty_cache(), max_delete=1, log=lambda _msg: None)
        self.assertTrue(result["aborted"])
        self.assertEqual(len(result["posted"]), 2)
        self.assertEqual(site.delete_calls, [])
        self.assertEqual(len(site.thumbs), 4)

    def test_delete_failure_is_reported_and_retried_next_run(self):
        site = make_site()
        site.fail_delete.add(candidate_id(1))
        cache = empty_cache()
        result = pp.prune_posted_candidates(site, cache, log=lambda _msg: None)
        self.assertEqual(result["failed"], [candidate_id(1)])
        self.assertEqual(result["deleted"], [candidate_id(2)])

        site.fail_delete.clear()
        site.thumb_calls.clear()
        result = pp.prune_posted_candidates(site, cache, log=lambda _msg: None)
        self.assertEqual(result["deleted"], [candidate_id(1)])
        self.assertEqual(site.thumb_calls, [])

    def test_only_recent_tweets_are_checked(self):
        site = make_site()
        # 直近 1 件 (9001) だけを見るなら、9002 で投稿済みの候補 2 は残る
        result = pp.prune_posted_candidates(site, empty_cache(), recent_tweets=1, log=lambda _msg: None)
        self.assertEqual(result["deleted"], [candidate_id(1)])
        self.assertEqual(site.image_calls, ["9001"])

    def test_missing_thumbnail_and_broken_image_are_skipped(self):
        site = make_site()
        site.thumbs[candidate_id(7)] = b"not an image"
        site.tweet_images["9004"] = b"not an image"
        missing = candidate_id(8)
        original_manifest = site.get_manifest
        site.get_manifest = lambda: {"items": original_manifest()["items"] + [{"id": missing}, {"id": "../etc"}]}

        cache = empty_cache()
        result = pp.prune_posted_candidates(site, cache, log=lambda _msg: None)
        self.assertEqual(sorted(result["deleted"]), [candidate_id(1), candidate_id(2)])
        self.assertNotIn(candidate_id(7), cache["candidates"])
        self.assertNotIn(missing, cache["candidates"])
        self.assertNotIn("../etc", site.thumb_calls)

    def test_nothing_to_do_without_candidates_or_tweets(self):
        site = FakeSite()
        site.add_tweet("9001", 23, seed=1)
        result = pp.prune_posted_candidates(site, empty_cache(), log=lambda _msg: None)
        self.assertEqual(result["posted"], [])
        self.assertEqual(site.image_calls, [])  # 候補が無ければ投稿画像も取得しない

        site = FakeSite()
        site.add_candidate(1, seed=1)
        result = pp.prune_posted_candidates(site, empty_cache(), log=lambda _msg: None)
        self.assertEqual(result["posted"], [])
        self.assertEqual(site.thumb_calls, [])


if __name__ == "__main__":
    unittest.main()

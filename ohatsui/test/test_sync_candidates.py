#!/usr/bin/env python3
"""
sync_candidates.py のユニットテスト
  - 色味加工 + リサイズ + JPEG再圧縮に対する pHash / dHash の一致精度
  - 元解像度維持 JPEG エンコード & サムネイル生成
  - R2 差分同期（重複PUT回避 / 自動削除 / dismissed尊重 / 容量上限ガード）
"""

import io
import json
import random
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "collector"))
import sync_candidates as sc  # noqa: E402


def make_scene_image(seed: int, size=(1920, 1080)) -> Image.Image:
    """構造のある擬似写真画像を生成（グラデーション背景 + 複数オブジェクト + ハイライト）"""
    rng = random.Random(seed)
    w, h = size
    img = Image.new("RGB", (w, h))
    draw = ImageDraw.Draw(img)

    # 背景グラデーション（横帯で高速描画）
    r1, g1, b1 = rng.randint(20, 200), rng.randint(20, 200), rng.randint(40, 230)
    r2, g2, b2 = rng.randint(20, 220), rng.randint(20, 220), rng.randint(20, 220)
    steps = 60
    for i in range(steps):
        t = i / (steps - 1)
        color = (
            int(r1 + (r2 - r1) * t),
            int(g1 + (g2 - g1) * t),
            int(b1 + (b2 - b1) * t),
        )
        y0 = int(h * i / steps)
        y1 = int(h * (i + 1) / steps) + 1
        draw.rectangle([0, y0, w, y1], fill=color)

    # ランダムな大〜中サイズの被写体（円・多角形・矩形）
    for _ in range(18):
        x0 = rng.randint(0, w - 100)
        y0 = rng.randint(0, h - 100)
        bw = rng.randint(w // 12, w // 3)
        bh = rng.randint(h // 12, h // 3)
        col = (rng.randint(10, 250), rng.randint(10, 250), rng.randint(10, 250))
        if rng.random() < 0.5:
            draw.ellipse([x0, y0, x0 + bw, y0 + bh], fill=col)
        else:
            draw.rectangle([x0, y0, x0 + bw, y0 + bh], fill=col)

    return img


def simulate_color_grade_and_x_compress(
    img: Image.Image,
    brightness: float = 1.0,
    contrast: float = 1.0,
    saturation: float = 1.0,
    rgb_scale=(1.0, 1.0, 1.0),
) -> Image.Image:
    """色味加工 + X 投稿時の 680px リサイズ & JPEG q75 再圧縮をシミュレート"""
    out = ImageEnhance.Brightness(img).enhance(brightness)
    out = ImageEnhance.Contrast(out).enhance(contrast)
    out = ImageEnhance.Color(out).enhance(saturation)

    # RGB 色温度・カラーバランス調整
    r, g, b = out.split()
    r = r.point(lambda v: min(255, max(0, int(v * rgb_scale[0]))))
    g = g.point(lambda v: min(255, max(0, int(v * rgb_scale[1]))))
    b = b.point(lambda v: min(255, max(0, int(v * rgb_scale[2]))))
    out = Image.merge("RGB", (r, g, b))

    # X の small サイズ (680px幅) + JPEG 圧縮
    new_h = int(out.height * 680 / out.width)
    out = out.resize((680, new_h), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    out.save(buf, format="JPEG", quality=75)
    buf.seek(0)
    return Image.open(buf).copy()


class FakeR2:
    """R2RestClient のインメモリモック（PUT / DELETE 回数を計測）"""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.put_calls: list[str] = []
        self.delete_calls: list[str] = []
        self.get_bytes_calls: list[str] = []

    def get_json(self, key: str, default):
        if key not in self.objects:
            return default
        return json.loads(self.objects[key].decode("utf-8"))

    def get_bytes(self, key: str) -> bytes | None:
        self.get_bytes_calls.append(key)
        return self.objects.get(key)

    def exists(self, key: str) -> bool:
        return key in self.objects

    def put_bytes(self, key: str, data: bytes, content_type: str):
        self.objects[key] = data
        self.put_calls.append(key)

    def delete(self, key: str):
        self.objects.pop(key, None)
        self.delete_calls.append(key)


class TestSyncCandidates(unittest.TestCase):
    def test_color_grading_and_x_recompression_match(self):
        """色味加工（暖色/寒色/高コントラスト/明暗）＋X圧縮でも確実に一致判定されること"""
        base_scenes = [make_scene_image(seed) for seed in range(1, 7)]
        archive = []
        for idx, scene in enumerate(base_scenes[:4]):
            # アーカイブ側は X に投稿された 680px JPEG 想定
            posted = simulate_color_grade_and_x_compress(scene)
            ph, dh = sc.compute_hashes(posted)
            archive.append({
                "tweet_id": f"1000{idx}",
                "created_at": f"2026-06-0{idx+1}T00:00:00.000Z",
                "text": "おはちょこ",
                "phash": ph,
                "dhash": dh,
            })

        # 投稿済み写真に対する各種色味加工バリエーション
        variants = [
            ("暖色＋明るめ", dict(brightness=1.18, contrast=1.12, saturation=1.25, rgb_scale=(1.12, 1.02, 0.88))),
            ("寒色＋コントラスト強", dict(brightness=0.90, contrast=1.30, saturation=0.85, rgb_scale=(0.88, 1.00, 1.15))),
            ("彩度高め＋暗め", dict(brightness=0.82, contrast=1.15, saturation=1.40, rgb_scale=(1.05, 0.96, 1.05))),
            ("ほぼモノクロ寄り", dict(brightness=1.05, contrast=1.20, saturation=0.15, rgb_scale=(1.0, 1.0, 1.0))),
        ]

        for idx, (label, params) in enumerate(variants):
            graded = simulate_color_grade_and_x_compress(base_scenes[idx], **params)
            ph, dh = sc.compute_hashes(graded)
            match = sc.find_best_archive_match(ph, dh, archive, phash_max=10, dhash_max=10)
            self.assertIsNotNone(match)
            self.assertTrue(
                match["matched"],
                f"{label} が未一致扱い: p={match['phash_dist']}, d={match['dhash_dist']}",
            )
            self.assertEqual(match["tweet_id"], f"1000{idx}")

        # 未投稿シーン (seed 5, 6) は不一致になること
        for scene in base_scenes[4:]:
            ph, dh = sc.compute_hashes(scene)
            match = sc.find_best_archive_match(ph, dh, archive, phash_max=10, dhash_max=10)
            self.assertFalse(
                match["matched"],
                f"別画像が誤一致: p={match['phash_dist']}, d={match['dhash_dist']}",
            )

    def test_full_jpeg_preserves_resolution_and_thumbnail_scales(self):
        """フル画像は解像度を落とさず JPEG 変換され、サムネイルは長辺 480px 以下になること"""
        rgba = make_scene_image(42, size=(2560, 1440)).convert("RGBA")
        full_bytes = sc.encode_full_jpeg(rgba, quality=92)
        thumb_bytes = sc.encode_thumbnail_jpeg(rgba)

        full_img = Image.open(io.BytesIO(full_bytes))
        thumb_img = Image.open(io.BytesIO(thumb_bytes))

        self.assertEqual(full_img.format, "JPEG")
        self.assertEqual(full_img.size, (2560, 1440))  # 解像度維持！
        self.assertEqual(thumb_img.format, "JPEG")
        self.assertLessEqual(max(thumb_img.size), sc.THUMB_MAX_EDGE)
        self.assertLess(len(thumb_bytes), len(full_bytes))

    def test_sync_to_r2_diff_delete_dismissed_and_quota(self):
        """R2 同期: 初回UP / 2回目重複PUT回避 / 投稿済み自動削除 / dismissed尊重 / 上限ガード"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            cache_path = tmp_dir / "local_hashes.json"
            photo_dir = tmp_dir / "photos"
            photo_dir.mkdir()

            for i in range(3):
                img = make_scene_image(100 + i, size=(1280, 720))
                img.save(photo_dir / f"vrc_{i}.png", format="PNG")

            local_items = sc.scan_local_photos(photo_dir, cache_path)
            self.assertEqual(len(local_items), 3)

            r2 = FakeR2()

            # 1回目同期: 3枚すべてアップロード
            sc.sync_to_r2(local_items, r2, max_candidates=200, max_total_mb=500, jpeg_quality=92)
            manifest = r2.get_json(sc.R2_MANIFEST_KEY, {})
            self.assertEqual(manifest["count"], 3)
            # 3枚 × (thumb + full) + manifest = 7 PUT
            self.assertEqual(len(r2.put_calls), 7)
            for item in manifest["items"]:
                self.assertTrue(item["filename"].endswith(".jpg"))
                self.assertEqual(item["width"], 1280)
                self.assertEqual(item["height"], 720)

            # 2回目同期（変更なし）: 画像の再 PUT は 0 回（manifest 1回のみ）
            r2.put_calls.clear()
            sc.sync_to_r2(local_items, r2, max_candidates=200, max_total_mb=500, jpeg_quality=92)
            self.assertEqual(r2.put_calls, [sc.R2_MANIFEST_KEY])

            # 1枚が投稿済みになり、もう1枚が /admin で手動除外されたケース
            dismissed_id = local_items[1]["id"]
            posted_id = local_items[0]["id"]
            keep_id = local_items[2]["id"]
            r2.put_bytes(
                sc.R2_DISMISSED_KEY,
                json.dumps({"ids": [dismissed_id]}).encode("utf-8"),
                "application/json",
            )
            r2.put_calls.clear()
            r2.delete_calls.clear()

            # posted_id は照合で除外済みとして unposted には含めない
            remaining_unposted = [x for x in local_items if x["id"] != posted_id]
            sc.sync_to_r2(remaining_unposted, r2, max_candidates=200, max_total_mb=500, jpeg_quality=92)

            manifest2 = r2.get_json(sc.R2_MANIFEST_KEY, {})
            self.assertEqual([x["id"] for x in manifest2["items"]], [keep_id])
            # posted と dismissed の thumb/full が自動削除されていること
            self.assertIn(f"candidates/thumb/{posted_id}.jpg", r2.delete_calls)
            self.assertIn(f"candidates/full/{posted_id}.jpg", r2.delete_calls)
            self.assertIn(f"candidates/thumb/{dismissed_id}.jpg", r2.delete_calls)
            self.assertIn(f"candidates/full/{dismissed_id}.jpg", r2.delete_calls)

            # 上限枚数ガード (max_candidates=1)
            r2_cap = FakeR2()
            sc.sync_to_r2(local_items, r2_cap, max_candidates=1, max_total_mb=500, jpeg_quality=92)
            self.assertEqual(r2_cap.get_json(sc.R2_MANIFEST_KEY, {})["count"], 1)

    def test_solo_filter_batching_cache_and_strict_consistency(self):
        """ソロ判定: バッチ処理 / 本人ソロのみ採用 / 2回目キャッシュヒット(API呼び出し0回) / 参照画像変更時再判定"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            photo_dir = tmp_dir / "photos"
            photo_dir.mkdir()

            for i in range(5):
                make_scene_image(200 + i, size=(640, 360)).save(photo_dir / f"shot_{i}.png", format="PNG")

            local_items = sc.scan_local_photos(photo_dir, tmp_dir / "local_hashes.json")
            self.assertEqual(len(local_items), 5)

            # 参照画像を1枚用意
            ref_path = tmp_dir / "ref.png"
            make_scene_image(999, size=(640, 360)).save(ref_path, format="PNG")
            ref_blobs, ref_sig = sc.load_reference_images(
                ref_paths=[str(ref_path)],
                site_url="https://example.invalid",
                archive_items=[],
                ref_cache_dir=tmp_dir / "refs",
            )
            self.assertEqual(len(ref_blobs), 1)
            self.assertEqual(len(ref_sig), 12)

            # 0番目: 本人ソロ, 1番目: 2ショット, 2番目: 他人ソロ, 3番目: ミスショット, 4番目: 本人ソロ
            expected_by_id = {
                local_items[0]["id"]: {"avatar_count": 1, "matches_self": True, "is_solo_self": True, "reason": "本人ソロ"},
                local_items[1]["id"]: {"avatar_count": 2, "matches_self": True, "is_solo_self": False, "reason": "2ショット"},
                local_items[2]["id"]: {"avatar_count": 1, "matches_self": False, "is_solo_self": False, "reason": "別アバターのソロ"},
                local_items[3]["id"]: {"avatar_count": 0, "matches_self": False, "is_solo_self": False, "reason": "ミスショット"},
                local_items[4]["id"]: {"avatar_count": 1, "matches_self": True, "is_solo_self": True, "reason": "本人ソロ"},
            }

            class FakeClassifier:
                def __init__(self):
                    self.calls = []

                def classify_batch(self, ref_images, batch):
                    self.calls.append([cid for cid, _ in batch])
                    return {cid: expected_by_id[cid] for cid, _ in batch}

            clf = FakeClassifier()
            cache_path = tmp_dir / "solo_cache.json"

            # 1回目: batch_size=2 なので 5枚 -> 3回のAPI呼び出し (2, 2, 1)
            passed, excluded = sc.filter_solo_self_candidates(
                unposted=local_items,
                classifier=clf,
                ref_images=ref_blobs,
                ref_sig=ref_sig,
                model="gemini-2.5-flash",
                cache_path=cache_path,
                batch_size=2,
            )
            self.assertEqual([len(c) for c in clf.calls], [2, 2, 1])
            self.assertEqual({x["id"] for x in passed}, {local_items[0]["id"], local_items[4]["id"]})
            self.assertEqual(len(excluded), 3)

            # 2回目: 全件キャッシュヒット -> API 呼び出し 0 回！
            clf.calls.clear()
            passed2, excluded2 = sc.filter_solo_self_candidates(
                unposted=local_items,
                classifier=clf,
                ref_images=ref_blobs,
                ref_sig=ref_sig,
                model="gemini-2.5-flash",
                cache_path=cache_path,
                batch_size=2,
            )
            self.assertEqual(clf.calls, [])
            self.assertEqual({x["id"] for x in passed2}, {local_items[0]["id"], local_items[4]["id"]})
            self.assertEqual(len(excluded2), 3)

            # 参照画像が変わったら再判定が走ること
            passed3, _ = sc.filter_solo_self_candidates(
                unposted=local_items,
                classifier=clf,
                ref_images=ref_blobs,
                ref_sig="different123",
                model="gemini-2.5-flash",
                cache_path=cache_path,
                batch_size=4,
            )
            self.assertEqual([len(c) for c in clf.calls], [4, 1])
            self.assertEqual(len(passed3), 2)

    def test_load_env_file_respects_existing_env(self):
        """.env 読み込み: コメント/クォート/export対応・既存環境変数は上書きしないこと"""
        import os

        with tempfile.TemporaryDirectory() as tmp:
            env_path = Path(tmp) / "test.env"
            env_path.write_text(
                "# comment\n"
                "TEST_OHATSUI_A=\"value_a\"\n"
                "export TEST_OHATSUI_B='value_b'\n"
                "TEST_OHATSUI_EMPTY=\n",
                encoding="utf-8",
            )
            os.environ["TEST_OHATSUI_A"] = "already_set"
            os.environ.pop("TEST_OHATSUI_B", None)
            os.environ.pop("TEST_OHATSUI_EMPTY", None)
            try:
                self.assertTrue(sc.load_env_file(env_path))
                self.assertEqual(os.environ["TEST_OHATSUI_A"], "already_set")
                self.assertEqual(os.environ["TEST_OHATSUI_B"], "value_b")
                self.assertNotIn("TEST_OHATSUI_EMPTY", os.environ)
            finally:
                os.environ.pop("TEST_OHATSUI_A", None)
                os.environ.pop("TEST_OHATSUI_B", None)

    def test_watch_controller_debounce_retry_and_periodic_archive(self):
        """--watch 制御: 連写デバウンス / 失敗時バックオフ再試行 / 定期アーカイブ掃除 / 月跨ぎサブフォルダ検知"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            m1 = root / "2026-12"
            m1.mkdir()
            make_scene_image(1, size=(256, 144)).save(m1 / "a.png", format="PNG")

            s0 = sc.snapshot_photo_dir(root, recursive=True)
            self.assertEqual(set(s0.keys()), {"2026-12/a.png"})

            ctrl = sc.WatchController(
                initial_snapshot=s0,
                debounce_sec=30.0,
                archive_interval_sec=1000.0,
                retry_backoff_sec=60.0,
                now_mono=0.0,
            )

            # 変化なし -> トリガーなし
            trig, diff = ctrl.step(s0, now_mono=10.0)
            self.assertIsNone(trig)
            self.assertEqual(diff, (0, 0, 0))

            # 月跨ぎ新フォルダ (2027-01/) に1枚目撮影 -> デバウンス開始
            m2 = root / "2027-01"
            m2.mkdir()
            make_scene_image(2, size=(256, 144)).save(m2 / "b.png", format="PNG")
            s1 = sc.snapshot_photo_dir(root, recursive=True)
            trig, diff = ctrl.step(s1, now_mono=20.0)
            self.assertIsNone(trig)
            self.assertEqual(diff, (1, 0, 0))

            # 15秒後に連写で2枚目 -> デバウンスタイマー延長
            make_scene_image(3, size=(256, 144)).save(m2 / "c.png", format="PNG")
            s2 = sc.snapshot_photo_dir(root, recursive=True)
            trig, diff = ctrl.step(s2, now_mono=35.0)
            self.assertIsNone(trig)
            self.assertEqual(diff, (1, 0, 0))

            # まだ30秒未満 (35+20=55) -> 待機
            trig, _ = ctrl.step(s2, now_mono=55.0)
            self.assertIsNone(trig)

            # 30秒経過 (35+30=65) -> まとめて1回だけ "change" 発火
            trig, _ = ctrl.step(s2, now_mono=65.0)
            self.assertEqual(trig, "change")

            # もし同期失敗したら 60秒バックオフ後に自動再試行されること
            ctrl.mark_failure(now_mono=65.0)
            self.assertIsNone(ctrl.step(s2, now_mono=100.0)[0])
            self.assertEqual(ctrl.step(s2, now_mono=126.0)[0], "change")

            # 成功後は変化なし状態に戻る
            ctrl.mark_success(now_mono=126.0)
            self.assertIsNone(ctrl.step(s2, now_mono=500.0)[0])

            # 定期アーカイブ掃除 (126 + 1000 = 1126) で "archive" 発火
            self.assertEqual(ctrl.step(s2, now_mono=1126.0)[0], "archive")

    def test_similar_posted_detects_retake_without_false_positive_on_time_only(self):
        """類似構図検知: わずかな角度/目線違いの別テイクは警告し、同ワールド20秒差でも別構図なら警告しないこと"""
        base = make_scene_image(77, size=(640, 360))
        # わずかに構図をズラした別テイク（3%ほど平行移動）
        retake = Image.new("RGB", base.size, (128, 128, 128))
        retake.paste(base, (18, 6))
        # 完全に別構図の写真（同じワールドで20秒後に撮影された想定）
        other = make_scene_image(88, size=(640, 360))

        ph_b, dh_b = sc.compute_hashes(base)
        ph_r, dh_r = sc.compute_hashes(retake)
        ph_o, dh_o = sc.compute_hashes(other)

        posted_local = [{
            "id": "aaaaaaaaaaaaaaaa",
            "filename": "posted.png",
            "taken_at": "2026-11-24T01:03:15Z",
            "world_id": "wrld_same",
            "phash": ph_b,
            "dhash": dh_b,
            "svec": sc.compute_struct_vec(base),
            "best_match": {"tweet_id": "9001", "created_at": "2026-11-24T09:00:00Z", "matched": True},
        }]
        archive_items = [{
            "tweet_id": "9001",
            "created_at": "2026-11-24T09:00:00Z",
            "phash": ph_b,
            "dhash": dh_b,
            "svec": sc.compute_struct_vec(base),
        }]

        cand_retake = {
            "id": "bbbbbbbbbbbbbbbb",
            "filename": "retake.png",
            "taken_at": "2026-11-24T01:03:03Z",  # 12秒前
            "world_id": "wrld_same",
            "phash": ph_r,
            "dhash": dh_r,
            "svec": sc.compute_struct_vec(retake),
        }
        cand_other_same_world = {
            "id": "cccccccccccccccc",
            "filename": "other.png",
            "taken_at": "2026-11-24T01:02:55Z",  # 20秒前・同ワールドだが別構図
            "world_id": "wrld_same",
            "phash": ph_o,
            "dhash": dh_o,
            "svec": sc.compute_struct_vec(other),
        }

        sim_retake = sc.find_similar_posted(cand_retake, posted_local, archive_items)
        self.assertIsNotNone(sim_retake)
        self.assertEqual(sim_retake["tweet_id"], "9001")
        self.assertGreaterEqual(sim_retake["similarity"], 80)

        sim_other = sc.find_similar_posted(cand_other_same_world, posted_local, archive_items)
        self.assertIsNone(sim_other)

    def test_similar_posted_detects_lighting_inverted_retake(self):
        """ライトON/OFFで被写体の明暗が反転した別テイクも輪郭相関(edgeNCC)で検知できること"""
        # 背景は青い空、右側に被写体（暗い版 vs 明るい版）
        def make_portrait(fg_color):
            img = Image.new("RGB", (640, 360), (90, 120, 170))
            d = ImageDraw.Draw(img)
            # 山シルエット（左）
            d.polygon([(0, 360), (0, 210), (140, 160), (280, 220), (360, 360)], fill=(35, 45, 70))
            # アバター頭・体シルエット（右）
            d.ellipse([360, 50, 560, 250], fill=fg_color)
            d.rectangle([390, 240, 530, 360], fill=fg_color)
            return img

        dark_backlit = make_portrait((45, 40, 75))     # ライトOFF（空より暗い）
        bright_lit = make_portrait((230, 225, 235))    # ライトON（空より明るい）

        ph_l, dh_l = sc.compute_hashes(bright_lit)
        ph_d, dh_d = sc.compute_hashes(dark_backlit)

        posted_local = [{
            "id": "1111111111111111",
            "filename": "lit.png",
            "taken_at": "2026-11-24T01:03:15Z",
            "world_id": "wrld_lament",
            "phash": ph_l,
            "dhash": dh_l,
            "svec": sc.compute_struct_vec(bright_lit),
            "evec": sc.compute_edge_vec(bright_lit),
            "best_match": {"tweet_id": "2125024218241016064", "created_at": "2026-11-24T00:00:00Z", "matched": True},
        }]
        cand_dark = {
            "id": "2222222222222222",
            "filename": "dark.png",
            "taken_at": "2026-11-24T01:02:53Z",
            "world_id": "wrld_lament",
            "phash": ph_d,
            "dhash": dh_d,
            "svec": sc.compute_struct_vec(dark_backlit),
            "evec": sc.compute_edge_vec(dark_backlit),
        }

        sim = sc.find_similar_posted(cand_dark, posted_local, [])
        self.assertIsNotNone(sim)
        self.assertEqual(sim["tweet_id"], "2125024218241016064")
        self.assertIn("別テイク", sim["reason"])

    def test_multi_avatar_r2_refs_classification_and_manifest(self):
        """複数アバター対応: R2顔参照読込・複数持ちアバターのソロ抽出・直近投稿アバター分類・manifest出力"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            photo_dir = tmp_dir / "photos"
            photo_dir.mkdir()

            for i in range(4):
                make_scene_image(300 + i, size=(640, 360)).save(photo_dir / f"vrc_{i}.png", format="PNG")
            local_items = sc.scan_local_photos(photo_dir, tmp_dir / "local_hashes.json")
            self.assertEqual(len(local_items), 4)

            r2 = FakeR2()
            face_a1 = sc.encode_thumbnail_jpeg(make_scene_image(501, size=(320, 320)))
            face_a2 = sc.encode_thumbnail_jpeg(make_scene_image(502, size=(320, 320)))
            face_b1 = sc.encode_thumbnail_jpeg(make_scene_image(503, size=(320, 320)))
            r2.put_bytes("candidates/avatars/r_aaaa11112222.jpg", face_a1, "image/jpeg")
            r2.put_bytes("candidates/avatars/r_aaaa33334444.jpg", face_a2, "image/jpeg")
            r2.put_bytes("candidates/avatars/r_bbbb11112222.jpg", face_b1, "image/jpeg")
            r2.put_bytes(
                sc.R2_AVATARS_KEY,
                json.dumps({
                    "updated_at": "2026-12-12T05:00:00Z",
                    "avatars": [
                        {"id": "av_11111111", "name": "白髪メガネ", "refs": ["r_aaaa11112222", "r_aaaa33334444"]},
                        {"id": "av_22222222", "name": "黒髪ケモ耳", "refs": ["r_bbbb11112222"]},
                    ],
                }).encode("utf-8"),
                "application/json",
            )

            # 1回目: R2から3枚の顔参照を取得してローカルにキャッシュ
            ref_cache_dir = tmp_dir / "refs"
            avatar_defs, ref_sig = sc.load_avatar_references(
                ref_paths=None,
                r2_client=r2,
                site_url="https://example.invalid",
                archive_items=[],
                ref_cache_dir=ref_cache_dir,
            )
            self.assertEqual(len(avatar_defs), 2)
            self.assertTrue(all(a["is_named"] for a in avatar_defs))
            self.assertEqual(len(r2.get_bytes_calls), 3)

            # 2回目: ローカルキャッシュヒットで R2 get_bytes 0回、かつ名前だけ変更されても ref_sig が変わらないこと
            r2.get_bytes_calls.clear()
            avatar_defs2, ref_sig2 = sc.load_avatar_references(
                ref_paths=None,
                r2_client=r2,
                site_url="https://example.invalid",
                archive_items=[],
                ref_cache_dir=ref_cache_dir,
            )
            self.assertEqual(r2.get_bytes_calls, [])
            self.assertEqual(ref_sig, ref_sig2)
            self.assertEqual([a["name"] for a in avatar_defs2], ["白髪メガネ", "黒髪ケモ耳"])

            # 候補4枚: [0]=白髪メガネソロ, [1]=黒髪ケモ耳ソロ, [2]=フレンドソロ(除外), [3]=白髪メガネ+フレンド2ショット(除外)
            mock_cand_results = {
                local_items[0]["id"]: {
                    "avatar_count": 1, "matches_self": True, "is_solo_self": True,
                    "avatar_id": "av_11111111", "avatar_name": "白髪メガネ", "reason": "白髪メガネソロ",
                },
                local_items[1]["id"]: {
                    "avatar_count": 1, "matches_self": True, "is_solo_self": True,
                    "avatar_id": "av_22222222", "avatar_name": "黒髪ケモ耳", "reason": "黒髪ケモ耳ソロ",
                },
                local_items[2]["id"]: {
                    "avatar_count": 1, "matches_self": False, "is_solo_self": False,
                    "avatar_id": "", "avatar_name": "", "reason": "別アバターソロ",
                },
                local_items[3]["id"]: {
                    "avatar_count": 2, "matches_self": True, "is_solo_self": False,
                    "avatar_id": "av_11111111", "avatar_name": "白髪メガネ", "reason": "2ショット",
                },
            }
            mock_tweet_results = {
                "9100": {
                    "avatar_count": 1, "matches_self": True, "is_solo_self": True,
                    "avatar_id": "av_11111111", "avatar_name": "白髪メガネ", "reason": "白髪メガネ",
                },
                "9101": {
                    "avatar_count": 1, "matches_self": True, "is_solo_self": True,
                    "avatar_id": "av_22222222", "avatar_name": "黒髪ケモ耳", "reason": "黒髪ケモ耳",
                },
            }

            class FakeMultiClassifier:
                def __init__(self):
                    self.calls = 0

                def classify_batch(self, av_defs, batch):
                    self.calls += 1
                    out = {}
                    for cid, _ in batch:
                        if cid in mock_cand_results:
                            out[cid] = mock_cand_results[cid]
                        elif cid in mock_tweet_results:
                            out[cid] = mock_tweet_results[cid]
                    return out

            clf = FakeMultiClassifier()
            passed, excluded = sc.filter_solo_self_candidates(
                unposted=local_items,
                classifier=clf,
                ref_images=avatar_defs,
                ref_sig=ref_sig,
                model="gemini-3.5-flash",
                cache_path=tmp_dir / "solo_cache.json",
                batch_size=4,
            )
            self.assertEqual(len(passed), 2)
            self.assertEqual(len(excluded), 2)
            by_id = {x["id"]: x for x in passed}
            self.assertEqual(by_id[local_items[0]["id"]]["avatar_name"], "白髪メガネ")
            self.assertEqual(by_id[local_items[1]["id"]]["avatar_name"], "黒髪ケモ耳")

            # 直近投稿アバター分類（キャッシュ済み画像を使用）
            tweet_img_dir = tmp_dir / "recent_imgs"
            tweet_img_dir.mkdir()
            (tweet_img_dir / "9100.jpg").write_bytes(face_a1)
            (tweet_img_dir / "9101.jpg").write_bytes(face_b1)
            archive_stub = [
                {"tweet_id": "9100", "created_at": "2026-12-11T00:00:00Z"},
                {"tweet_id": "9101", "created_at": "2026-12-10T00:00:00Z"},
            ]
            recent_av = sc.classify_recent_archive_avatars(
                archive_items=archive_stub,
                site_url="https://example.invalid",
                classifier=clf,
                avatar_defs=avatar_defs,
                ref_sig=ref_sig,
                model="gemini-3.5-flash",
                cache_path=tmp_dir / "recent_av_cache.json",
                img_cache_dir=tweet_img_dir,
            )
            self.assertEqual(recent_av["9100"]["avatar_name"], "白髪メガネ")
            self.assertEqual(recent_av["9101"]["avatar_name"], "黒髪ケモ耳")

            # manifest.json に avatars, recent_tweet_avatars, 各アイテムの avatar_id/avatar_name が保存されること
            sc.sync_to_r2(
                unposted=passed,
                r2=r2,
                max_candidates=200,
                max_total_mb=500,
                jpeg_quality=92,
                avatar_defs=avatar_defs,
                recent_tweet_avatars=recent_av,
            )
            manifest = r2.get_json(sc.R2_MANIFEST_KEY, {})
            self.assertEqual(len(manifest["avatars"]), 2)
            self.assertEqual(manifest["recent_tweet_avatars"]["9100"]["avatar_id"], "av_11111111")
            manifest_items = {x["id"]: x for x in manifest["items"]}
            self.assertEqual(manifest_items[local_items[0]["id"]]["avatar_id"], "av_11111111")
            self.assertEqual(manifest_items[local_items[1]["id"]]["avatar_id"], "av_22222222")


if __name__ == "__main__":
    unittest.main(verbosity=2)

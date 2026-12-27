"""Offline tests only. Run with python3 -B tools/ohatsui/backup/test_backup.py."""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

import backup
import cloud
import snapshot


def record(key, data):
    return {'key': key, 'size': len(data), 'etag': hashlib.md5(data, usedforsecurity=False).hexdigest()}


def source():
    with sqlite3.connect(':memory:') as db:
        db.executescript((Path(__file__).resolve().parents[3] / 'ohatsui/schema.sql').read_text())
        db.row_factory = sqlite3.Row
        objects = [dict(row) for row in db.execute(snapshot.SCHEMA)]
    return objects, [dict(zip(snapshot.COLUMNS, ['123', '123', "おはよう☀️\n'\"", '2026-12-27',
                                                'https://example.invalid', 1, 2, 'ohachoco']))]


def samples():
    return {
        'candidates/manifest.json': b'{"count":1,"items":[{"id":"c1","thumb_bytes":3,"full_bytes":4}]}',
        'candidates/dismissed.json': b'{"ids":[]}',
        'candidates/avatars.json': b'{"avatars":[{"refs":["a1"]}]}',
        'candidates/avatars/a1.jpg': b'avatar',
        'candidates/full/c1.jpg': b'full',
        'candidates/thumb/c1.jpg': b'jpg',
        'images/small/123.jpg': b'image',
    }


class BackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.data = samples()
        self.items = {k: record(k, v) for k, v in self.data.items()}
        for obj, name, value in [
            (cloud, 'check_bindings', Mock()), (cloud, 'inventory', Mock(return_value=self.items)),
            (cloud, 'read_db', Mock(return_value=source())), (cloud, 'sync_objects', self.sync),
        ]:
            self.enterContext(patch.object(obj, name, value))
        self.enterContext(patch('sys.stdout', new=io.StringIO()))

    # Preserve original functions so even unexpected calls cannot reach Cloudflare.
    inventory = staticmethod(cloud.inventory)
    sync_objects = staticmethod(cloud.sync_objects)

    def sync(self, root, items):
        return self.sync_objects(root, items, lambda *args: self.data[args[3]])

    def test_incremental_transfer_and_removed_files(self):
        root = self.root / 'r2'
        self.assertEqual(self.sync(root, self.items), len(self.items))
        self.assertEqual(self.sync(root, self.items), 0)
        del self.items['images/small/123.jpg']
        (root / 'candidates/full/c1.jpg').write_bytes(b'wrong')
        self.assertEqual(self.sync(root, self.items), 1)
        self.assertFalse((root / 'images/small/123.jpg').exists())
        self.items['candidates/full/c1.jpg']['etag'] = '0' * 32
        with self.assertRaises(ValueError):
            self.sync(root, self.items)

    def test_pagination_and_untrusted_names(self):
        values = [self.items[key] for key in sorted(self.items)[:2]]
        read = Mock(side_effect=[json.dumps([values[0]]), json.dumps([values[1]]), '[]'])
        self.assertEqual(list(self.inventory(read)), [v['key'] for v in values])
        self.assertEqual(read.call_args.args[-2:], ('--start-after', values[1]['key']))
        for name in ['../escape', '/host', 'images/../x', 'x//y', '--other', '.']:
            with self.assertRaises(ValueError):
                cloud.safe_key(name)
        with self.assertRaises(ValueError):
            self.inventory(Mock(return_value=json.dumps([values[0]])))

    def test_bad_candidate_and_avatar_references(self):
        for bad in ['candidates/full/c1.jpg', 'candidates/avatars/a1.jpg']:
            with self.subTest(bad=bad), patch.dict(self.items):
                del self.items[bad]
                with self.assertRaises(ValueError):
                    snapshot.capture(self.root)

    def test_capture_roundtrip_and_tampering(self):
        result = snapshot.capture(self.root)
        self.assertEqual(snapshot.verify(self.root), result)
        self.assertEqual(snapshot.sqlite_rows(self.root / 'tweets.sqlite'), source())
        for file in ['r2/images/small/123.jpg', 'tweets.sqlite']:
            path = self.root / file
            original = path.read_bytes()
            path.write_bytes(b'x' * len(original))
            with self.assertRaises(ValueError):
                snapshot.verify(self.root)
            path.write_bytes(original)

    def test_concurrent_change_retries_and_aborts(self):
        cloud.inventory.side_effect = [self.items, {}, self.items, self.items]
        with patch('snapshot.time.sleep'):
            self.assertEqual(snapshot.capture(self.root)['objects'], 7)
            cloud.inventory.side_effect = [self.items, {}] * 3
            with self.assertRaisesRegex(RuntimeError, 'consistent'):
                snapshot.capture(self.root)

    def test_schema_change_and_empty_db_stop_backup(self):
        schema, tweets = source()
        path = self.root / 'test.sqlite'
        with self.assertRaises(ValueError):
            snapshot.write_db(path, schema, [])
        with self.assertRaises(ValueError):
            snapshot.write_db(path, schema + [dict(type='table', name='other')], tweets)

    @unittest.skipUnless(shutil.which('restic'), 'restic is required for encrypted integration test')
    def test_two_real_encrypted_snapshots_and_safe_restore(self):
        store = backup.Repository(self.root / 'local', self.root / 'key')
        with store.locked():
            store.init()
            with self.assertRaises(ValueError):
                store.init()
            first = store.backup(self.root / 'one')
            self.assertEqual(first['objects'], 7)
            del self.items['images/small/123.jpg']
            second = store.backup(self.root / 'two')
            self.assertEqual(second['uncached_posts'], 1)
            self.assertEqual(len(store.snapshots()), 2)
            self.assertEqual(store.restore(first['snapshot'], self.root / 'recover')['objects'], 7)
            with self.assertRaises(FileExistsError):
                store.restore('latest', self.root / 'recover')
            store.restic('check', '--read-data')


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()

"""Exercise both supported schema paths and a logical restore, entirely in memory."""
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2] / 'ohatsui'
CURRENT = (BACKEND / 'schema.sql').read_text()
MIGRATION = (BACKEND / 'migrations/001_add_sonota_type.sql').read_text()
# Frozen copy of the old bootstrap at cb43170. Never run this against D1.
LEGACY = """
CREATE TABLE IF NOT EXISTS tweets (
    id TEXT PRIMARY KEY, tweet_id TEXT UNIQUE NOT NULL, text TEXT NOT NULL,
    created_at TEXT NOT NULL, image_url TEXT, like_count INTEGER NOT NULL DEFAULT 0,
    retweet_count INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL DEFAULT 'ohachoco' CHECK(type IN ('ohachoco','konchoco','konbanchoco'))
);
CREATE INDEX IF NOT EXISTS idx_created_at ON tweets(created_at);
CREATE INDEX IF NOT EXISTS idx_type ON tweets(type);
"""
TYPES = ('ohachoco', 'konchoco', 'konbanchoco', 'sonota')


def insert(db, index, kind):
    db.execute('INSERT INTO tweets VALUES (?,?,?,?,?,?,?,?)',
               (str(index), str(index), f'投稿{index}', '2026-12-01T00:00:00Z',
                'https://example.invalid/photo' if index else None, 10+index, index, kind))


def snapshot(db):
    columns = db.execute('PRAGMA table_info(tweets)').fetchall()
    indexes = sorted((name, unique, db.execute('SELECT name FROM pragma_index_info(?)', (name,)).fetchall())
                     for _, name, unique, *_ in db.execute('PRAGMA index_list(tweets)'))
    rows = db.execute('SELECT * FROM tweets ORDER BY id').fetchall()
    return columns, indexes, rows


class SchemaTests(unittest.TestCase):
    def build(self, legacy):
        with closing(sqlite3.connect(':memory:')) as db:
            db.executescript(LEGACY if legacy else CURRENT)
            for index, kind in enumerate(TYPES[:3]):
                insert(db, index, kind)
            if legacy:
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'CHECK'):
                    insert(db, 3, 'sonota')
                before = snapshot(db)
                db.executescript(MIGRATION)
                self.assertEqual(before, snapshot(db))
            insert(db, 3, 'sonota')
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'CHECK'):
                insert(db, 4, 'unknown')
            with closing(sqlite3.connect(':memory:')) as restored:
                restored.executescript('\n'.join(db.iterdump()))
                self.assertEqual(restored.execute('PRAGMA integrity_check').fetchone(), ('ok',))
                self.assertEqual(snapshot(db), snapshot(restored))
                self.assertEqual(len(snapshot(restored)[2]), 4)
            return snapshot(db)

    def test_fresh_and_upgraded_match_after_restore(self):
        self.assertEqual(self.build(legacy=False), self.build(legacy=True))


if __name__ == '__main__':
    unittest.main()

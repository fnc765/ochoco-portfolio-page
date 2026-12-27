"""Build a portable, verified SQLite database plus the original R2 object tree."""
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import shutil
import sqlite3
import time

import cloud
from cloud import require, safe_key

COLUMNS = ['id', 'tweet_id', 'text', 'created_at', 'image_url', 'like_count', 'retweet_count', 'type']
METADATA = ['candidates/manifest.json', 'candidates/avatars.json', 'candidates/dismissed.json']
SCHEMA = ("SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' "
          "AND name NOT GLOB '_cf_*' ORDER BY type,name")


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def sqlite_rows(file):
    with closing(sqlite3.connect(file.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'SQLite integrity check failed')
        require(not db.execute('PRAGMA foreign_key_check').fetchall(), 'SQLite foreign key check failed')
        db.row_factory = sqlite3.Row
        return ([dict(row) for row in db.execute(SCHEMA)],
                [dict(row) for row in db.execute('SELECT * FROM tweets ORDER BY id')])


def write_db(file, schema, tweets):
    # Stop on schema expansion instead of silently dropping new production data.
    tables = [obj for obj in schema if obj['type'] == 'table']
    require([obj['name'] for obj in tables] == ['tweets'] and tweets, 'Review new or empty D1 schema')
    require(all(set(row) == set(COLUMNS) for row in tweets), 'Review changed tweet columns')
    file.unlink(missing_ok=True)
    with closing(sqlite3.connect(file)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA temp_store=MEMORY')
        with db:
            for obj in sorted(schema, key=lambda obj: obj['type'] != 'table'):
                kind = obj['type']
                require(kind in ('table', 'index') and obj['sql'].upper().startswith('CREATE ' + kind.upper() + ' '),
                        'Review unsupported D1 schema')
                db.execute(obj['sql'])
            db.executemany('INSERT INTO tweets VALUES (?,?,?,?,?,?,?,?)',
                           ([row[name] for name in COLUMNS] for row in tweets))
    require(sqlite_rows(file) == (schema, tweets), 'Local SQLite differs from the D1 batch')


def links(root, items, tweets):
    folder = root / 'r2'
    manifest, avatars, dismissed = [json.loads((folder / name).read_bytes()) for name in METADATA]
    require(isinstance(dismissed['ids'], list), 'Invalid dismissed list')
    require(manifest['count'] == len(manifest['items']), 'Candidate count mismatch')
    refs = [ref for avatar in avatars['avatars'] for ref in avatar['refs']]
    for ref in refs:
        require('candidates/avatars/' + ref + '.jpg' in items, 'Missing avatar image')
    for item in manifest['items']:
        for variant in ['thumb', 'full']:
            path = 'candidates/' + variant + '/' + item['id'] + '.jpg'
            require(items.get(path, {}).get('size') == item[variant + '_bytes'], 'Missing candidate image')
    # Posted images are a cache. A new post can legitimately arrive before its JPEG.
    missing = sum('images/small/' + row['tweet_id'] + '.jpg' not in items
                  for row in tweets if row['image_url'])
    return dict(posts=len(tweets), objects=len(items), bytes=sum(x['size'] for x in items.values()),
                candidates=manifest['count'], avatars=len(avatars['avatars']), references=len(refs),
                uncached_posts=missing)


def verify(root):
    index = json.loads((root / 'snapshot.json').read_bytes())
    require(index['format'] == 1 and index['bucket'] == cloud.BUCKET, 'Unexpected archive')
    db = root / 'tweets.sqlite'
    require(digest(db) == index['database_sha256'], 'SQLite checksum mismatch')
    schema, tweets = sqlite_rows(db)
    require(schema == index['schema'], 'SQLite schema mismatch')
    files = index['objects']
    folder = root / 'r2'
    found = set()
    for path in folder.rglob('*'):
        require(not path.is_symlink(), 'Unexpected symlink')
        if path.is_file():
            found.add(path.relative_to(folder).as_posix())
    require(found == set(files), 'Incomplete R2 file set')
    for key, item in files.items():
        path = folder / safe_key(key)
        require(item['key'] == key and path.stat().st_size == item['size']
                and digest(path) == item['sha256'], 'R2 file verification failed')
    counts = links(root, files, tweets)
    require(index['counts'] == counts, 'Restored totals changed')
    return counts


def capture(root):
    cloud.check_bindings()
    for attempt in range(3):
        items = cloud.inventory()
        size = sum(item['size'] for item in items.values())
        existing = sum(p.stat().st_size for p in (root / 'r2').rglob('*') if p.is_file())
        require(shutil.disk_usage(root).free + existing > size + 64 * 1024**2,
                'Insufficient temporary capacity')
        try:
            downloaded = cloud.sync_objects(root / 'r2', items)
        except ValueError:
            if attempt == 2:
                raise
            time.sleep(2)
            continue
        schema, tweets = cloud.read_db()
        stamp = datetime.now(timezone.utc).isoformat()
        if items == cloud.inventory():
            break
        print('R2 changed during backup, refreshing the local copy', flush=True)
    else:
        raise RuntimeError('No consistent R2 inventory')
    db = root / 'tweets.sqlite'
    write_db(db, schema, tweets)
    counts = links(root, items, tweets)
    index = dict(format=1, timestamp=stamp, bucket=cloud.BUCKET, counts=counts,
                 database_sha256=digest(db), schema=schema,
                 objects={key: dict(item, sha256=digest(root / 'r2' / key)) for key, item in items.items()})
    (root / 'snapshot.json').write_text(json.dumps(index, sort_keys=True, ensure_ascii=False) + '\n')
    print('R2 files fetched this pass:', downloaded, flush=True)
    verify(root)
    return counts

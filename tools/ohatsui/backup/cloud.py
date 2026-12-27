"""Read the portfolio's deployed D1 schema, rows and complete R2 bucket via cf."""
import concurrent.futures
import hashlib
import json
import os
import re
import subprocess
import time

BUCKET = 'ohatui-images'
PROJECT = 'ochoco-portfolio'
PAGE_SIZE = 1000


def require(condition, message):
    if not condition:
        raise ValueError(message)


def cf(*args):
    # CLI diagnostics and JSON may include credentials, file names or row data.
    for attempt in range(4):
        try:
            proc = subprocess.run(['cf', *args], capture_output=True, timeout=90)
            if proc.returncode == 0:
                return proc.stdout
            if b'429' in proc.stderr:
                time.sleep(20)
        except subprocess.TimeoutExpired:
            pass
        if attempt < 3:
            time.sleep(2 ** attempt)
    raise RuntimeError('Cloudflare read failed: ' + ' '.join(args[:2]))


def check_bindings():
    project = json.loads(cf('pages', 'get', PROJECT))
    prod = project['deployment_configs']['production']
    require(project['name'] == PROJECT and project['production_branch'] == 'main'
            and prod['d1_databases']['DB']['id'] == os.environ['DB_ID']
            and prod['r2_buckets']['IMAGES']['name'] == BUCKET, 'Production bindings changed')


def safe_key(key):
    parts = key.split('/')
    require(re.fullmatch(r'[a-zA-Z0-9_.@/-]+', key) and not key.startswith('-')
            and all(part not in ('', '.', '..') for part in parts), 'Unexpected R2 key')
    return key


def inventory(read=cf):
    result = {}
    after = []
    while True:
        page = json.loads(read('r2', 'objects', 'list', '--bucket-name', BUCKET,
                               '--per-page', str(PAGE_SIZE), *after))
        require(isinstance(page, list), 'Unexpected R2 list response')
        if not page:
            break
        for item in page:
            key = safe_key(item['key'])
            require(not after or key > after[-1], 'Incomplete or unordered R2 listing')
            require(re.fullmatch('[0-9a-f]{32}', item['etag']) and item['size'] >= 0,
                    'Unexpected R2 object metadata')
            result[key] = item
            after = ['--start-after', key]
    require(result, 'Refusing empty R2 backup')
    return result


def matches(data, item):
    # R2 reports MD5 for these single-part uploads. The archive uses SHA-256 as well.
    return (len(data) == item['size'] and
            hashlib.md5(data, usedforsecurity=False).hexdigest() == item['etag'])


def sync_objects(root, items, read=cf):
    root.mkdir(parents=True, exist_ok=True)
    for old in root.rglob('*'):
        require(not old.is_symlink(), 'Unexpected symlink')
        if old.is_file() and old.relative_to(root).as_posix() not in items:
            old.unlink()  # Local staging directory only. Never delete anything on R2.

    def fetch(item):
        key = safe_key(item['key'])
        target = root / key
        if target.is_file() and matches(target.read_bytes(), item):
            return 0
        data = read('r2', 'objects', 'get', key, '--bucket-name', BUCKET)
        require(matches(data, item), 'Object changed during download or checksum mismatch')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return 1

    # Read the small, mutable candidate set first. Keep API concurrency low.
    count = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        work = [pool.submit(fetch, item) for item in items.values()]
        try:
            for future in concurrent.futures.as_completed(work):
                fetched = future.result()
                count += fetched
                if fetched and count % 100 == 0:
                    print('R2 downloads:', count, flush=True)
        except BaseException:
            for job in work:
                job.cancel()
            raise
    return count


def read_db():
    # One D1 batch, all SELECTs. Do not run migrations or block writes with a bulk export.
    sql = ("SELECT type,name,sql FROM sqlite_schema "
           "WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name; "
           "SELECT count(*) AS n FROM tweets; SELECT * FROM tweets ORDER BY id;")
    batch = json.loads(cf('d1', 'query', os.environ['DB_ID'], '--sql', sql))
    require(len(batch) == 3 and all(r['success'] for r in batch), 'D1 read failed')
    schema, counts, tweets = [r['results'] for r in batch]
    require(len(tweets) == counts[0]['n'] > 0, 'Unexpected D1 row count')
    return schema, tweets

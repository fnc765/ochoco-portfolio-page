#!/usr/bin/env node
/**
 * functions/api/collect.js / fetch-tweet.js のテスト
 * D1 の代わりに node:sqlite (Node 22+) に schema.sql を流し込んで実際の SQL を実行する。
 * 外部 API (FixTweet) は globalThis.fetch をモックして呼ばない。
 *
 *   node ohatsui/test/test-collect.mjs
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { onRequestPost } from '../functions/api/collect.js';
import { onRequestGet as fetchTweetGet } from '../functions/api/fetch-tweet.js';

const SECRET = 'test-secret';
const TWEET_URL = 'https://x.com/ochoco0215/status/2033698551092617246';
const TWEET_ID = '2033698551092617246';
const IMAGE_URL = 'https://pbs.twimg.com/media/HDkmDC7bEAAnbQX.jpg';

// Cloudflare Workers 独自の crypto.subtle.timingSafeEqual を Node 上で補う
if (!crypto.subtle.timingSafeEqual) {
    crypto.subtle.timingSafeEqual = (a, b) =>
        a.byteLength === b.byteLength && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

// FixTweet API モック（呼ばれた回数を数える）
let fetchCalls = 0;
globalThis.fetch = async () => {
    fetchCalls++;
    return Response.json({
        tweet: {
            text: 'おはちょこ🍫☀',
            created_timestamp: 1773706493,
            likes: 39,
            retweets: 2,
            media: { photos: [{ url: IMAGE_URL }] },
        },
    });
};

/** node:sqlite を D1 の prepare().bind().run() 形式で包む */
function makeD1() {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    return {
        raw: db,
        prepare(sql) {
            return {
                bind(...params) {
                    return { run: async () => db.prepare(sql).run(...params) };
                },
            };
        },
    };
}

async function post(env, body) {
    const request = new Request('https://example.com/api/collect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
        body: JSON.stringify(body),
    });
    const res = await onRequestPost({ request, env, waitUntil: () => {} });
    return { status: res.status, data: await res.json().catch(() => null) };
}

let errors = 0;
function check(label, value, expected) {
    if (JSON.stringify(value) === JSON.stringify(expected)) {
        console.log(`  ✓ ${label}`);
    } else {
        console.error(`  ✗ ${label}: got ${JSON.stringify(value)}, expected ${JSON.stringify(expected)}`);
        errors++;
    }
}

function row(env) {
    return env.DB.raw.prepare('SELECT * FROM tweets WHERE id = ?').get(TWEET_ID);
}

// ── 送り直しで日時・画像が消えないこと ─────────────────────────
console.log('=== 登録済みツイートの送り直し ===');
{
    const env = { COLLECT_SECRET: SECRET, DB: makeD1() };
    const first = await post(env, {
        tweet_url: TWEET_URL,
        text: 'おはちょこ🍫',
        created_at: '2026-03-17T00:14:53.000Z',
        image_url: IMAGE_URL,
        like_count: 39,
        retweet_count: 2,
    });
    check('初回登録 200', first.status, 200);

    // 日時・画像なしで送り直す（以前は created_at が「今」、image_url が NULL になっていた）
    const again = await post(env, { tweet_url: TWEET_URL, text: 'おはちょこ🍫（再送）', like_count: 10, retweet_count: 1 });
    check('再送 200', again.status, 200);
    const r = row(env);
    check('created_at は元のまま', r.created_at, '2026-03-17T00:14:53.000Z');
    check('image_url は元のまま', r.image_url, IMAGE_URL);
    check('text は更新', r.text, 'おはちょこ🍫（再送）');
    check('like_count は大きい方', r.like_count, 39);
    check('retweet_count は大きい方', r.retweet_count, 2);

    // 日時を明示して送ると更新できる（/admin での日時修正）
    await post(env, { tweet_url: TWEET_URL, text: 'おはちょこ🍫', created_at: '2026-03-18T00:00:00.000Z', like_count: 50, retweet_count: 3 });
    const r2 = row(env);
    check('明示した created_at で更新', r2.created_at, '2026-03-18T00:00:00.000Z');
    check('like_count 増加は反映', r2.like_count, 50);

    const count = env.DB.raw.prepare('SELECT COUNT(*) AS n FROM tweets').get().n;
    check('行は1件のまま', count, 1);
}

console.log('\n=== 新規登録で日時なしならサーバー時刻 ===');
{
    const env = { COLLECT_SECRET: SECRET, DB: makeD1() };
    const before = Date.now();
    await post(env, { tweet_url: TWEET_URL, text: 'おはちょこ', like_count: 0, retweet_count: 0 });
    const t = Date.parse(row(env).created_at);
    check('created_at は受信時刻付近', t >= before - 1000 && t <= Date.now() + 1000, true);
}

// ── いいね数・RT数の数値化 ─────────────────────────────────
console.log('\n=== like_count / retweet_count の数値化 ===');
{
    const env = { COLLECT_SECRET: SECRET, DB: makeD1() };
    await post(env, {
        tweet_url: TWEET_URL, text: 'おはちょこ', created_at: '2026-03-17T00:00:00Z',
        like_count: '<img src=x onerror=alert(1)>', retweet_count: '12',
    });
    const r = row(env);
    check('数値でない like_count は 0', r.like_count, 0);
    check('数字文字列の retweet_count は整数', r.retweet_count, 12);
    check('like_count の型は integer', typeof r.like_count, 'number');

    await post(env, { tweet_url: TWEET_URL, text: 'おはちょこ', like_count: -5, retweet_count: 3.7 });
    const r2 = row(env);
    check('負数は 0 扱い（既存値を維持）', r2.like_count, 0);
    check('小数は切り捨て（既存 12 を維持）', r2.retweet_count, 12);
}

console.log('\n=== 既存行に数値でない like_count が残っている場合 ===');
{
    const env = { COLLECT_SECRET: SECRET, DB: makeD1() };
    // 修正前のコードで保存されうる文字列入りの行
    env.DB.raw.prepare(
        'INSERT INTO tweets (id, tweet_id, text, created_at, like_count, retweet_count) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(TWEET_ID, TWEET_ID, 'おはちょこ', '2026-03-17T00:00:00.000Z', '<img src=x onerror=alert(1)>', '7');
    await post(env, { tweet_url: TWEET_URL, text: 'おはちょこ', like_count: 3, retweet_count: 1 });
    const r = row(env);
    check('文字列の like_count は整数で上書き', r.like_count, 3);
    check('数字文字列の retweet_count は整数 7', r.retweet_count, 7);
}

// ── タイプ判定 ─────────────────────────────────────────
console.log('\n=== タイプ判定（挨拶語で判定） ===');
{
    const cases = [
        ['おはちょこ🍫 今夜はこんばんライブ！', 'ohachoco'],
        ['おはちょこ～ こんにちはの人もいるかな', 'ohachoco'],
        ['こんちょこ～', 'konchoco'],
        ['こんばんちょこ🌙', 'konbanchoco'],
    ];
    for (const [text, expected] of cases) {
        const env = { COLLECT_SECRET: SECRET, DB: makeD1() };
        const res = await post(env, { tweet_url: TWEET_URL, text, created_at: '2026-03-17T00:00:00Z', like_count: 0, retweet_count: 0 });
        check(`"${text}" → ${expected}`, res.data?.type, expected);
    }
}

// ── fetch-tweet の認証 ───────────────────────────────────
console.log('\n=== /api/fetch-tweet の認証 ===');
{
    const env = { COLLECT_SECRET: SECRET };
    const url = `https://example.com/api/fetch-tweet?url=${encodeURIComponent(TWEET_URL)}`;

    fetchCalls = 0;
    const noAuth = await fetchTweetGet({ request: new Request(url), env });
    check('トークンなしは 401', noAuth.status, 401);
    const badAuth = await fetchTweetGet({ request: new Request(url, { headers: { Authorization: 'Bearer wrong' } }), env });
    check('不一致トークンは 401', badAuth.status, 401);
    check('未認証では FixTweet を呼ばない', fetchCalls, 0);

    const ok = await fetchTweetGet({ request: new Request(url, { headers: { Authorization: `Bearer ${SECRET}` } }), env });
    check('正しいトークンは 200', ok.status, 200);
    check('取得結果の like_count', (await ok.json()).like_count, 39);

    const noSecret = await fetchTweetGet({ request: new Request(url), env: {} });
    check('COLLECT_SECRET 未設定は 503', noSecret.status, 503);
}

if (errors) {
    console.error(`\n✗ ${errors} エラーあり`);
    process.exit(1);
}
console.log('\n✓ 全テスト OK');

/**
 * GET    /api/candidates/:id?variant=thumb|full
 * DELETE /api/candidates/:id
 *
 * 未投稿おはつい候補の画像配信（サムネ/フル解像度）と、手動除外（R2削除 + dismissed記録）。
 *
 * 認証: COLLECT_SECRET による Bearer トークン認証必須
 * バインディング:
 *   env.IMAGES         -> R2 bucket "ohatui-images"
 *   env.COLLECT_SECRET -> 管理用シークレット
 */

const CANDIDATE_ID_RE = /^[a-f0-9]{16}$/;
const ALLOWED_VARIANTS = new Set(['thumb', 'full']);
const MANIFEST_KEY = 'candidates/manifest.json';
const DISMISSED_KEY = 'candidates/dismissed.json';
const MAX_DISMISSED_IDS = 2000;

/** トークンと秘密をSHA-256でハッシュ化して定数時間比較（長さ漏洩防止） */
async function timingSafeCompare(token, secret) {
    const enc = new TextEncoder();
    const [hashA, hashB] = await Promise.all([
        crypto.subtle.digest('SHA-256', enc.encode(token)),
        crypto.subtle.digest('SHA-256', enc.encode(secret)),
    ]);
    return crypto.subtle.timingSafeEqual(hashA, hashB);
}

async function authorize(request, env) {
    const secret = env.COLLECT_SECRET;
    if (!secret) {
        return Response.json({ error: 'COLLECT_SECRET not configured' }, { status: 503 });
    }
    const authHeader = request.headers.get('Authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token || !(await timingSafeCompare(token, secret))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return null;
}

export async function onRequestGet({ request, params, env }) {
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    const id = params.id ?? '';
    if (!CANDIDATE_ID_RE.test(id)) {
        return Response.json({ error: 'Invalid candidate ID' }, { status: 400 });
    }

    const url = new URL(request.url);
    const variant = url.searchParams.get('variant') || 'thumb';
    if (!ALLOWED_VARIANTS.has(variant)) {
        return Response.json({ error: 'Invalid variant (must be thumb or full)' }, { status: 400 });
    }

    const key = `candidates/${variant}/${id}.jpg`;
    try {
        const obj = await env.IMAGES.get(key);
        if (!obj) {
            return Response.json({ error: 'Candidate image not found' }, { status: 404 });
        }

        const rawCt = obj.httpMetadata?.contentType || '';
        const contentType = rawCt.startsWith('image/') ? rawCt : 'image/jpeg';

        return new Response(obj.body, {
            headers: {
                'Content-Type': contentType,
                // id は内容ハッシュのためブラウザ側で安全にキャッシュ可能（共有CDNには乗せない）
                'Cache-Control': 'private, max-age=86400, immutable',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        console.error(`[candidates] GET ${key} error:`, err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

export async function onRequestDelete({ request, params, env }) {
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    const id = params.id ?? '';
    if (!CANDIDATE_ID_RE.test(id)) {
        return Response.json({ error: 'Invalid candidate ID' }, { status: 400 });
    }

    try {
        // 1. サムネ・フル画像を R2 から削除（R2 DELETE は無料）
        await Promise.all([
            env.IMAGES.delete(`candidates/thumb/${id}.jpg`),
            env.IMAGES.delete(`candidates/full/${id}.jpg`),
        ]);

        // 2. manifest.json から対象 ID を除外
        let remaining = 0;
        const manifestObj = await env.IMAGES.get(MANIFEST_KEY);
        if (manifestObj) {
            try {
                const manifest = await manifestObj.json();
                const items = Array.isArray(manifest.items)
                    ? manifest.items.filter(item => item.id !== id)
                    : [];
                const totalBytes = items.reduce(
                    (sum, item) => sum + (item.full_bytes || 0) + (item.thumb_bytes || 0),
                    0,
                );
                remaining = items.length;
                const updatedManifest = {
                    ...manifest,
                    updated_at: new Date().toISOString(),
                    total_bytes: totalBytes,
                    count: items.length,
                    items,
                };
                await env.IMAGES.put(MANIFEST_KEY, JSON.stringify(updatedManifest, null, 2), {
                    httpMetadata: { contentType: 'application/json; charset=utf-8' },
                });
            } catch (parseErr) {
                console.warn('[candidates] manifest update skipped:', parseErr);
            }
        }

        // 3. dismissed.json に追記（次回の PC 同期で復活しないようにする）
        let dismissedIds = [];
        const dismissedObj = await env.IMAGES.get(DISMISSED_KEY);
        if (dismissedObj) {
            try {
                const parsed = await dismissedObj.json();
                if (Array.isArray(parsed.ids)) {
                    dismissedIds = parsed.ids.filter(x => typeof x === 'string' && CANDIDATE_ID_RE.test(x));
                }
            } catch {
                dismissedIds = [];
            }
        }
        if (!dismissedIds.includes(id)) {
            dismissedIds.push(id);
            if (dismissedIds.length > MAX_DISMISSED_IDS) {
                dismissedIds = dismissedIds.slice(-MAX_DISMISSED_IDS);
            }
        }
        await env.IMAGES.put(
            DISMISSED_KEY,
            JSON.stringify({ updated_at: new Date().toISOString(), ids: dismissedIds }, null, 2),
            { httpMetadata: { contentType: 'application/json; charset=utf-8' } },
        );

        return Response.json(
            { ok: true, id, remaining },
            {
                headers: {
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            },
        );
    } catch (err) {
        console.error(`[candidates] DELETE ${id} error:`, err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

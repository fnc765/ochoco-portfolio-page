import { authorize } from '../../../auth.js';

/**
 * GET    /api/candidates/:id?variant=thumb|full
 * DELETE /api/candidates/:id
 *
 * 未投稿おはつい候補の画像配信（サムネ/フル解像度）と、手動除外（R2削除 + dismissed記録）。
 *
 * 認証: 管理用、または投稿済み候補の整理専用（一覧はIDのみ、画像はサムネのみ）
 * バインディング:
 *   env.IMAGES         -> R2 bucket "ohatui-images"
 */

const CANDIDATE_ID_RE = /^[a-f0-9]{16}$/;
const ALLOWED_VARIANTS = new Set(['thumb', 'full']);
const MANIFEST_KEY = 'candidates/manifest.json';
const DISMISSED_KEY = 'candidates/dismissed.json';
const MAX_DISMISSED_IDS = 2000;

export async function onRequestGet({ request, params, env }) {
    const { error, role } = await authorize(request, env, 'admin', 'prune');
    if (error) return error;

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

    if (role === 'prune' && variant !== 'thumb') {
        return Response.json({ error: 'Forbidden' }, {
            status: 403, headers: { 'Cache-Control': 'no-store' },
        });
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
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        console.error(`[candidates] GET ${key} error:`, err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

export async function onRequestDelete({ request, params, env }) {
    const { error } = await authorize(request, env, 'admin', 'prune');
    if (error) return error;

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

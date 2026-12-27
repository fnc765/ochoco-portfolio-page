import { authorize } from '../../auth.js';

/**
 * GET /api/candidates
 * 未投稿おはつい候補の一覧 (R2: candidates/manifest.json) を返す。
 *
 * 認証: 管理用、または投稿済み候補の整理専用（一覧はIDのみ、画像はサムネのみ）
 * バインディング:
 *   env.IMAGES         -> R2 bucket "ohatui-images"
 */

const MANIFEST_KEY = 'candidates/manifest.json';

export async function onRequestGet({ request, env }) {
    const { error, role } = await authorize(request, env, 'admin', 'prune');
    if (error) return error;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    try {
        const obj = await env.IMAGES.get(MANIFEST_KEY);
        if (role === 'prune') {
            const items = obj ? (await obj.json()).items : [];
            return Response.json({ items: items.map(({ id }) => ({ id })) }, {
                headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
            });
        }
        if (!obj) {
            return Response.json(
                { updated_at: null, total_bytes: 0, count: 0, items: [] },
                {
                    headers: {
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                },
            );
        }

        const text = await obj.text();
        return new Response(text, {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        console.error('[candidates] GET error:', err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

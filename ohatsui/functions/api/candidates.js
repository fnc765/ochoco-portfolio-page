/**
 * GET /api/candidates
 * 未投稿おはつい候補の一覧 (R2: candidates/manifest.json) を返す。
 *
 * 認証: COLLECT_SECRET による Bearer トークン認証必須（未投稿画像を非公開に保つため）
 * バインディング:
 *   env.IMAGES         -> R2 bucket "ohatui-images"
 *   env.COLLECT_SECRET -> 管理用シークレット
 */

const MANIFEST_KEY = 'candidates/manifest.json';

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

export async function onRequestGet({ request, env }) {
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    try {
        const obj = await env.IMAGES.get(MANIFEST_KEY);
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

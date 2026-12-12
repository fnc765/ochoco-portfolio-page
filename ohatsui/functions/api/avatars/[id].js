/**
 * GET    /api/avatars/:id  — 顔参照サムネイル画像 (:id = r_xxxxxx) を配信
 * DELETE /api/avatars/:id  — アバター全体 (:id = av_xxxx) または個別の顔画像 (:id = r_xxxxxx) を削除
 *
 * 認証: COLLECT_SECRET による Bearer トークン認証必須
 */

const AVATARS_JSON_KEY = 'candidates/avatars.json';
const AVATAR_IMG_PREFIX = 'candidates/avatars/';
const AVATAR_ID_RE = /^av_[a-f0-9]{8}$/;
const REF_ID_RE = /^r_[a-f0-9]{12}$/;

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
    if (!REF_ID_RE.test(id)) {
        return Response.json({ error: 'Invalid face reference ID' }, { status: 400 });
    }

    try {
        const obj = await env.IMAGES.get(`${AVATAR_IMG_PREFIX}${id}.jpg`);
        if (!obj) {
            return Response.json({ error: 'Reference image not found' }, { status: 404 });
        }
        return new Response(obj.body, {
            headers: {
                'Content-Type': 'image/jpeg',
                'Cache-Control': 'private, max-age=86400, immutable',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        console.error(`[avatars] GET ${id} error:`, err);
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
    const isAvatar = AVATAR_ID_RE.test(id);
    const isRef = REF_ID_RE.test(id);
    if (!isAvatar && !isRef) {
        return Response.json({ error: 'Invalid ID' }, { status: 400 });
    }

    try {
        const obj = await env.IMAGES.get(AVATARS_JSON_KEY);
        const doc = obj ? await obj.json().catch(() => ({ avatars: [] })) : { avatars: [] };
        let avatars = Array.isArray(doc.avatars) ? doc.avatars : [];
        const refsToDelete = [];

        if (isAvatar) {
            const target = avatars.find(a => a.id === id);
            if (!target) {
                return Response.json({ error: 'Avatar not found' }, { status: 404 });
            }
            if (Array.isArray(target.refs)) {
                for (const r of target.refs) {
                    if (REF_ID_RE.test(r)) refsToDelete.push(r);
                }
            }
            avatars = avatars.filter(a => a.id !== id);
        } else {
            let found = false;
            for (const av of avatars) {
                if (Array.isArray(av.refs) && av.refs.includes(id)) {
                    av.refs = av.refs.filter(r => r !== id);
                    refsToDelete.push(id);
                    found = true;
                }
            }
            if (!found) {
                return Response.json({ error: 'Reference image not found' }, { status: 404 });
            }
            // 参照画像が 0 枚になったアバターは自動整理
            avatars = avatars.filter(av => Array.isArray(av.refs) && av.refs.length > 0);
        }

        await Promise.all(refsToDelete.map(r => env.IMAGES.delete(`${AVATAR_IMG_PREFIX}${r}.jpg`)));

        const updatedDoc = {
            updated_at: new Date().toISOString(),
            avatars,
        };
        await env.IMAGES.put(AVATARS_JSON_KEY, JSON.stringify(updatedDoc, null, 2), {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });

        return Response.json(
            { ok: true, deleted_id: id, avatars },
            {
                headers: {
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            },
        );
    } catch (err) {
        console.error(`[avatars] DELETE ${id} error:`, err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

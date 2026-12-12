/**
 * GET  /api/avatars  — 登録済みマイアバター一覧 (R2: candidates/avatars.json) を返す
 * POST /api/avatars  — 切り抜いた顔参照画像 (320x320 JPEG Base64) を R2 に保存しアバター登録/追加する
 *
 * 認証: COLLECT_SECRET による Bearer トークン認証必須
 * バインディング:
 *   env.IMAGES         -> R2 bucket "ohatui-images"
 *   env.COLLECT_SECRET -> 管理用シークレット
 */

const AVATARS_JSON_KEY = 'candidates/avatars.json';
const AVATAR_IMG_PREFIX = 'candidates/avatars/';
const MAX_AVATARS = 20;
const MAX_REFS_PER_AVATAR = 3;
const MAX_IMAGE_BYTES = 300 * 1024; // 320x320 JPEG は通常 15〜40KB
const AVATAR_ID_RE = /^av_[a-f0-9]{8}$/;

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

function randomHex(byteLen) {
    const arr = new Uint8Array(byteLen);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function decodeBase64Jpeg(rawBase64) {
    if (typeof rawBase64 !== 'string' || !rawBase64) return null;
    const cleaned = rawBase64.replace(/^data:image\/jpeg;base64,/i, '').trim();
    if (!cleaned || cleaned.length > MAX_IMAGE_BYTES * 2) return null;
    try {
        const bin = atob(cleaned);
        if (bin.length < 64 || bin.length > MAX_IMAGE_BYTES) return null;
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
        }
        // JPEG マジックバイト (FF D8 FF) 検証
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
            return null;
        }
        return bytes;
    } catch {
        return null;
    }
}

async function loadAvatarsDoc(imagesBucket) {
    const obj = await imagesBucket.get(AVATARS_JSON_KEY);
    if (!obj) {
        return { updated_at: null, avatars: [] };
    }
    try {
        const parsed = await obj.json();
        return {
            updated_at: parsed.updated_at || null,
            avatars: Array.isArray(parsed.avatars) ? parsed.avatars : [],
        };
    } catch {
        return { updated_at: null, avatars: [] };
    }
}

export async function onRequestGet({ request, env }) {
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    try {
        const doc = await loadAvatarsDoc(env.IMAGES);
        return Response.json(doc, {
            headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        console.error('[avatars] GET error:', err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

export async function onRequestPost({ request, env }) {
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    if (!env.IMAGES) {
        return Response.json({ error: 'R2 bucket IMAGES not configured' }, { status: 503 });
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
    const avatarIdParam = typeof body?.avatar_id === 'string' ? body.avatar_id.trim() : '';
    const jpegBytes = decodeBase64Jpeg(body?.image_base64);

    if (!jpegBytes) {
        return Response.json({ error: 'Invalid or oversized JPEG image' }, { status: 400 });
    }

    try {
        const doc = await loadAvatarsDoc(env.IMAGES);
        const avatars = doc.avatars;

        let target = null;
        if (avatarIdParam) {
            if (!AVATAR_ID_RE.test(avatarIdParam)) {
                return Response.json({ error: 'Invalid avatar_id' }, { status: 400 });
            }
            target = avatars.find(a => a.id === avatarIdParam) || null;
            if (!target) {
                return Response.json({ error: 'Avatar not found' }, { status: 404 });
            }
            if (rawName && rawName.length <= 24) {
                target.name = rawName;
            }
        } else {
            if (!rawName || rawName.length > 24) {
                return Response.json({ error: 'アバター名は 1〜24 文字で入力してください' }, { status: 400 });
            }
            // 同名アバターが既にあればそこへ顔参照を追加
            target = avatars.find(a => a.name === rawName) || null;
            if (!target) {
                if (avatars.length >= MAX_AVATARS) {
                    return Response.json({ error: `登録できるアバターは最大 ${MAX_AVATARS} 体までです` }, { status: 400 });
                }
                target = {
                    id: `av_${randomHex(4)}`,
                    name: rawName,
                    refs: [],
                    created_at: new Date().toISOString(),
                };
                avatars.push(target);
            }
        }

        if (!Array.isArray(target.refs)) target.refs = [];
        if (target.refs.length >= MAX_REFS_PER_AVATAR) {
            return Response.json(
                { error: `1アバターあたりの顔参照画像は最大 ${MAX_REFS_PER_AVATAR} 枚までです（不要な画像を削除してから追加してください）` },
                { status: 400 },
            );
        }

        const refId = `r_${randomHex(6)}`;
        await env.IMAGES.put(`${AVATAR_IMG_PREFIX}${refId}.jpg`, jpegBytes, {
            httpMetadata: { contentType: 'image/jpeg' },
        });

        target.refs.push(refId);
        const updatedDoc = {
            updated_at: new Date().toISOString(),
            avatars,
        };

        await env.IMAGES.put(AVATARS_JSON_KEY, JSON.stringify(updatedDoc, null, 2), {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });

        return Response.json(
            { ok: true, avatar: target, ref_id: refId, updated_at: updatedDoc.updated_at },
            {
                headers: {
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            },
        );
    } catch (err) {
        console.error('[avatars] POST error:', err);
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

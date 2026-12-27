// Private Pages Functions module. Each handler explicitly lists its allowed roles.
const bindings = {
    admin: 'COLLECT_SECRET',
    check: 'OHATSUI_CHECK_SECRET',
    refresh: 'OHATSUI_REFRESH_SECRET',
    prune: 'OHATSUI_PRUNE_SECRET',
};

function reject(status) {
    return { error: Response.json(
        { error: status === 401 ? 'Unauthorized' : 'Authentication not configured' },
        { status, headers: { 'Cache-Control': 'no-store' } },
    ) };
}

export async function authorize(request, env, ...allowed) {
    const configured = Object.values(bindings).map(name => env[name])
        .filter(value => typeof value === 'string' && value.trim());
    // A reused credential must never grant the union of two roles.
    if (new Set(configured).size !== configured.length) return reject(503);
    const roles = allowed.filter(role => configured.includes(env[bindings[role]]));
    if (!roles.length) return reject(503);

    const header = request.headers.get('Authorization') ?? '';
    if (!header.startsWith('Bearer ') || header.length === 7) return reject(401);
    // Compare fixed-length digests for all allowed keys, even after a match.
    const digest = value => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    const [token, ...keys] = await Promise.all([
        digest(header.slice(7)), ...roles.map(role => digest(env[bindings[role]])),
    ]);
    const matches = keys.map(key => crypto.subtle.timingSafeEqual(token, key));
    const role = roles[matches.indexOf(true)];
    return role ? { role } : reject(401);
}

const version = '1.9.2';
const ALLOWED_HOST_RE = /^(?:api\.hindsight\.vectorize\.io|api\.hindsight\.ai|localhost|127\.0\.0\.1)$/i;

function handlePing(_req, res, { id = 'st-kb-research-proxy', source = 'extension' } = {}) {
    res.setHeader('X-ST-KBR-Proxy', '1');
    return res.json({ ok: true, id, version, source });
}

async function handleHindsight(req, res) {
    res.setHeader('X-ST-KBR-Proxy', '1');
    try {
        const { url, apiKey, body, method = 'POST' } = req.body || {};
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            return res.status(405).json({ error: 'Unsupported method' });
        }
        res.setHeader('X-ST-KBR-Method', method);
        if (!url || typeof url !== 'string') {
            return res.status(400).json({ error: 'Missing target url' });
        }
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return res.status(400).json({ error: 'Unsupported protocol' });
        }
        // 安全限制：只允许转发到 Hindsight 官方云端或本机，防止滥用成开放 SSRF 代理
        if (!ALLOWED_HOST_RE.test(parsed.hostname)) {
            return res.status(403).json({ error: `Host not allowed: ${parsed.hostname}` });
        }

        const hasBody = body != null && !['GET', 'HEAD'].includes(method);
        const headers = hasBody ? { 'Content-Type': 'application/json' } : {};
        if (apiKey) headers.Authorization = `Bearer ${String(apiKey).trim()}`;

        const upstream = await fetch(url, {
            method,
            redirect: 'error',
            headers,
            ...(hasBody ? { body: JSON.stringify(body) } : {}),
        });
        const text = await upstream.text();
        res.status(upstream.status);
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
        return res.send(text);
    } catch (err) {
        return res.status(502).json({ error: String(err?.message || err) });
    }
}

module.exports = { version, handlePing, handleHindsight };

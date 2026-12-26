/**
 * ST KB Research - 可选 SillyTavern Server Plugin（解决 Hindsight Cloud 浏览器 CORS 拦截）
 *
 * 安装方法：
 * 1. 将本文件放到 SillyTavern/plugins/st-kb-research-proxy/index.js
 * 2. 在 SillyTavern config.yaml 中设置 enableServerPlugins: true
 * 3. 重启 SillyTavern，在扩展中开启「通过酒馆服务端代理转发 Hindsight」即可。
 */

const ALLOWED_HOST_RE = /^(?:api\.hindsight\.vectorize\.io|localhost|127\.0\.0\.1)$/i;

const info = {
    version: '1.9.0',
    id: 'st-kb-research-proxy',
    name: 'ST KB Research Hindsight Proxy',
    description: 'Forward Hindsight API requests server-side to bypass browser CORS restrictions.',
};

async function init(router) {
    router.get('/ping', (_req, res) => {
        res.setHeader('X-ST-KBR-Proxy', '1');
        res.json({ ok: true, id: info.id });
    });

    router.post('/hindsight', async (req, res) => {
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
    });
}

async function exit() {}

module.exports = { info, init, exit };

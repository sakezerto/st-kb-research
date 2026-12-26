// 永久加载器。只需将 index.js 和 package.json 安装到 plugins/st-kb-research-proxy/。
const fs = require('node:fs');
const path = require('node:path');

const info = {
    version: '1.9.2',
    id: 'st-kb-research-proxy',
    name: 'ST KB Research Hindsight Proxy',
    description: 'Forward Hindsight API requests server-side to bypass browser CORS restrictions.',
};

const stRoot = process.env.ST_KBR_EXT_ROOT
    ? path.resolve(process.env.ST_KBR_EXT_ROOT)
    : path.resolve(__dirname, '../..');
const localHandler = path.join(__dirname, 'handler.js');
const data = path.join(stRoot, 'data');
const relativeHandler = path.join('extensions', 'third-party', 'st-kb-research', 'server-plugin', 'handler.js');
let cache;

function* candidates() {
    yield path.join(data, 'default-user', relativeHandler);
    yield path.join(stRoot, 'public', 'scripts', relativeHandler);
    yield path.join(stRoot, relativeHandler);
    if (fs.existsSync(data)) {
        for (const entry of fs.readdirSync(data, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== 'default-user') {
                yield path.join(data, entry.name, relativeHandler);
            }
        }
    }
    yield localHandler;
}

function isInside(root, file) {
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function resolveLatestHandler() {
    try {
        for (const candidate of candidates()) {
            if (!fs.existsSync(candidate)) continue;
            const filePath = fs.realpathSync.native(candidate);
            if (!isInside(__dirname, filePath) && !isInside(fs.realpathSync.native(stRoot), filePath)) break;
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) continue;
            const { mtimeMs } = stat;
            if (cache?.filePath !== filePath || cache.mtimeMs !== mtimeMs) {
                // 损坏的版本也记录时间戳，避免每次请求重复执行失败的模块。
                cache = { filePath, mtimeMs, mod: null };
                const resolved = require.resolve(filePath);
                if (resolved !== filePath) break;
                delete require.cache[resolved];
                const mod = require(resolved);
                if (typeof mod?.handleHindsight === 'function') cache.mod = mod;
            }
            if (!cache.mod) break;
            const source = candidate === localHandler ? 'local' : 'extension';
            return { mod: cache.mod, source };
        }
    } catch (err) {
        console.warn('[st-kb-research-proxy] 使用内置代理', err?.message);
    }
    return { mod: builtin, source: 'builtin' };
}

async function init(router) {
    router.get('/ping', (req, res) => {
        const { mod, source } = resolveLatestHandler();
        const metadata = { id: info.id, version: mod.version || info.version, source };
        if (typeof mod.handlePing === 'function') return mod.handlePing(req, res, metadata);
        res.setHeader('X-ST-KBR-Proxy', '1');
        return res.json({ ok: true, ...metadata });
    });

    router.post('/hindsight', (req, res) => {
        return resolveLatestHandler().mod.handleHindsight(req, res);
    });
}

// 保留 v1.9.0 的完整转发逻辑，独立安装时无需依赖扩展文件。
const ALLOWED_HOST_RE = /^(?:api\.hindsight\.vectorize\.io|api\.hindsight\.ai|localhost|127\.0\.0\.1)$/i;
const builtin = { version: info.version, handleHindsight: builtinHandleHindsight };

async function builtinHandleHindsight(req, res) {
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

async function exit() {}

module.exports = { info, init, exit };

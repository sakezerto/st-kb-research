import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import kb from './index.js';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mod = 'st_kb_research';
const v1 = mod + '_local_kb_v1';
const v2 = mod + '_local_kb_v2';
const base = 'https://api.hindsight.vectorize.io';
const banks = base + '/v1/default/banks';
const json = (data, status = 200) => Response.json(data, { status });
const answer = content => json({ choices: [{ message: { content } }] });
let s, ctx, storage;
const originals = Object.getOwnPropertyDescriptors(globalThis);
function install(name, value) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
beforeEach(() => {
    storage = new Map();
    install('localStorage', { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) });
    s = { ...structuredClone(kb.DEFAULT_SETTINGS), hindsightBankId: ' global ', showChatToggle: false };
    ctx = { chatId: 'A', chatMetadata: {}, extensionSettings: { [mod]: s } };
    install('SillyTavern', { getContext: () => ctx });
    install('fetch', async () => { throw Error('Unexpected network request'); });
});
afterEach(() => {
    for (const name of ['navigator', 'toastr', 'localStorage', 'SillyTavern', 'fetch', 'window', 'document', 'Option', 'StKbResearch', 'stKbResearchInterceptor']) {
        if (originals[name]) Object.defineProperty(globalThis, name, originals[name]);
        else delete globalThis[name];
    }
});

test('首次读取独立库也将 v1 全量迁至默认库，清空后不重复迁移', () => {
    const old = [{ topic: '主题', summary: '内容', keywords: ['旧'] }, { id: 42, topic: '另一条' }];
    storage.set(v1, JSON.stringify(old));
    kb.setChatBoundKbId('other');
    assert.deepEqual(kb.loadLocalKb(), []);
    assert.deepEqual(JSON.parse(storage.get(v2)), { global: old });
    kb.saveLocalKb([], 'global');
    assert.deepEqual(kb.loadLocalKb('global'), []);
    storage.delete(v2);
    s.hindsightBankId = ' ';
    assert.deepEqual(kb.loadLocalKb('st_web_kb'), old);
});

test('元数据优先，兼容延迟保存、无元数据与解绑后修改默认值', () => {
    let saves = 0;
    ctx.getCurrentChatId = () => 'native';
    ctx.saveMetadataDebounced = () => saves++;
    kb.setChatBoundKbId(' first ');
    assert.equal(saves, 1);
    assert.equal(s.chatKbBindings.native, 'first');
    assert.equal(ctx.chatMetadata[mod].boundKbId, 'first');
    s.chatKbBindings.native = 'fallback';
    assert.equal(kb.getEffectiveKbId(), 'first');
    delete ctx.chatMetadata;
    assert.equal(kb.getEffectiveKbId(), 'fallback');
    kb.setChatBoundKbId('');
    assert.equal(kb.getChatBoundKbId(), '');
    assert.equal(kb.getEffectiveKbId(), 'global');
    s.hindsightBankId = 'changed';
    assert.equal(kb.getEffectiveKbId(), 'changed');
});

test('同名主题按对话隔离，旧签名和显式指定库均可用', () => {
    delete ctx.chatMetadata;
    for (const id of ['A', 'B', '__proto__']) {
        ctx.chatId = id;
        kb.setChatBoundKbId(id);
        kb.upsertLocalKb('主题', id);
        assert.equal(kb.queryLocalKb('主题'), '【主题】' + id);
    }
    ctx.chatId = 'A';
    assert.equal(kb.queryLocalKb('主题'), '【主题】A');
    assert.equal(kb.queryLocalKb('主题', 30, 600, 'B'), '【主题】B');
    kb.saveLocalKb([]);
    assert.equal(kb.queryLocalKb('主题'), null);
    assert.equal(kb.loadLocalKb('B').length, 1);
});

test('多对话 recall、联网自动沉淀、retain 回退和连接测试均使用对应 Bank', async () => {
    Object.assign(s, { hindsightUrl: base, hindsightApiKey: parent, llmBaseUrl: 'https://model', llmModel: 'mock' });
    const calls = [];
    let hit = false;
    const fetchImpl = async (url, opts) => {
        calls.push([url, opts.method, JSON.parse(opts.body)]);
        if (url.endsWith('/chat/completions')) return answer('资料' + ctx.chatId);
        if (url.endsWith('/recall')) return json({ results: hit ? [{ text: '云端' + url.split('/').at(-3) }] : [] });
        return json({}, url.endsWith('/memories') ? 404 : 200);
    };
    for (const id of ['A', 'B']) {
        ctx.chatId = id;
        ctx.chatMetadata = {};
        kb.setChatBoundKbId(id);
        const path = banks + '/' + id + '/memories';
        hit = false;
        calls.length = 0;
        const result = await kb.resolveResearchForMessage('查：主题', { settings: s, fetchImpl });
        assert.equal(result.text, '资料' + id);
        assert.equal(kb.runtime.lastDebug.kbId, id);
        assert.equal(kb.loadLocalKb()[0].summary, result.text);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls.map(c => c[0]), [path + '/recall', 'https://model/chat/completions', path, path + '/retain']);
        assert.ok(calls.every(c => c[1] === 'POST'));
        assert.equal(calls.at(-1)[2].items[0].content, '【主题】\n资料' + id);
        hit = true;
        assert.equal((await kb.lookupKb('主题', s, fetchImpl)).text, '云端' + id);
        assert.ok((await kb.testHindsightConnection(s, fetchImpl)).ok);
        assert.equal(calls.at(-1)[0], path + '/recall');
    }
    hit = false;
    assert.equal((await kb.resolveResearchForMessage('主题', { settings: s, fetchImpl, kbId: 'A' })).text, '【主题】资料A');
});

test('ID 边界、目录去重、三种云端列表格式和备注保留', async () => {
    for (const bad of ['', 'a b', '中文', 'a/b', 'a'.repeat(65)]) {
        assert.equal(kb.validateKbId(bad).ok, false);
        assert.match(kb.validateKbId(bad).message, /英文字母、数字、下划线和连字符/);
    }
    assert.ok(kb.validateKbId(' A_1- ').ok);
    assert.ok(kb.validateKbId('a'.repeat(64)).ok);
    s.hindsightUrl = 'https://ui.hindsight.vectorize.io/';
    kb.ensureKbInCatalog('A', { name: '甲', createdAt: 1 }, s);
    const rows = [{ bank_id: 'A' }, { id: 'B', name: '乙' }, {}];
    for (const data of [rows, { banks: rows }, { items: rows }]) {
        let request;
        const result = await kb.listHindsightBanks(s, async (...args) => {
            request = args;
            return json(data);
        });
        assert.equal(request[0], banks);
        assert.equal(request[1].method, 'GET');
        assert.equal('body' in request[1], false);
        assert.deepEqual(result.banks, [{ id: 'A', name: '' }, { id: 'B', name: '乙' }]);
    }
    assert.equal(s.kbCatalog.length, 2);
    assert.deepEqual(s.kbCatalog[0], { id: 'A', name: '甲', source: 'hindsight', createdAt: 1 });
});

test('创建先 PUT，仅遇 404/405 回退 POST，非法 ID 不发请求', async () => {
    s.hindsightUrl = base;
    for (const status of [200, 404, 405, 403]) {
        const calls = [];
        const result = await kb.createHindsightBank(' bank ', '备注', s, async (url, opts) => {
            calls.push([url, opts.method, JSON.parse(opts.body)]);
            return json({}, calls.length === 1 ? status : 201);
        });
        assert.equal(result.ok, status !== 403);
        const expected = [[banks + '/bank', 'PUT', { name: '备注 (bank)' }]];
        if ([404, 405].includes(status)) expected.push([banks, 'POST', { bank_id: 'bank', name: '备注 (bank)' }]);
        assert.deepEqual(calls, expected);
    }
    let called = false;
    assert.equal((await kb.createHindsightBank('中文', '', s, () => { called = true; })).ok, false);
    assert.equal(called, false);
});

test('前端代理封装和旧代理提示', async () => {
    Object.assign(s, { hindsightUrl: base, hindsightUseServerProxy: true });
    const calls = [];
    const mock = async (url, opts) => {
        calls.push([url, opts.method, JSON.parse(opts.body)]);
        return json({}, 405);
    };
    const list = await kb.listHindsightBanks(s, mock);
    const create = await kb.createHindsightBank('abc', '', s, mock);
    assert.ok(list.needsProxyUpdate && create.needsProxyUpdate);
    assert.match(create.message, /server-plugin\/index.js.*重启酒馆/);
    assert.deepEqual(calls.map(c => c[2].method), ['GET', 'PUT', 'POST']);
    assert.ok(calls.every(c => c[0] === '/api/plugins/st-kb-research-proxy/hindsight' && c[1] === 'POST'));
    assert.equal('body' in calls[0][2], false);
    assert.deepEqual(calls[1][2].body, { name: 'abc' });
    const legacyProxy = async () => {
        const resp = json({});
        resp.headers.set('X-ST-KBR-Proxy', '1');
        return resp;
    };
    assert.ok((await kb.createHindsightBank('test', '', s, legacyProxy)).needsProxyUpdate);
});

async function checkProxyRules(proxy) {
    let route;
    await proxy.init({ get() {}, post(path, handler) { if (path === '/hindsight') route = handler; } });
    const calls = [];
    install('fetch', async (...args) => { calls.push(args); return json({}, 201); });
    async function send(method, url = banks, payload) {
        const headers = {};
        const res = {
            setHeader(key, value) { headers[key] = value; },
            status(code) { this.code = code; return this; },
            json() {}, send() {},
        };
        await route({ body: { method, url, apiKey: ' test ', body: arguments.length < 3 ? { name: 'a' } : payload } }, res);
        assert.equal(headers['X-ST-KBR-Proxy'], '1');
        if (res.code !== 405) assert.equal(headers['X-ST-KBR-Method'], method || 'POST');
        return res.code;
    }
    for (const method of ['GET', 'PUT', 'POST', undefined, 'PATCH', 'DELETE']) {
        assert.equal(await send(method), 201);
        const [url, opts] = calls.at(-1);
        assert.equal(url, banks);
        assert.equal(opts.method, method || 'POST');
        assert.equal(opts.redirect, 'error');
        assert.equal(opts.headers.Authorization, 'Bearer test');
        if (method === 'GET') {
            assert.equal('body' in opts, false);
            assert.equal('Content-Type' in opts.headers, false);
        }
        else assert.deepEqual(JSON.parse(opts.body), { name: 'a' });
    }
    assert.equal(await send('GET', 'https://api.hindsight.ai/v1/default/banks'), 201);
    assert.equal(await send('GET', 'https://api.hindsight.ai.invalid'), 403);
    assert.equal(await send('GET', base + '.invalid'), 403);
    assert.equal(await send('GET', 'file://localhost/path'), 400);
    for (const method of ['HEAD', 'TRACE', 'CONNECT']) assert.equal(await send(method), 405);
    assert.equal(calls.length, 7);
    for (const host of ['localhost', '127.0.0.1']) assert.equal(await send('GET', 'http://' + host), 201);
    for (const empty of [null, undefined]) {
        await send('DELETE', scoped + '/id', empty);
        const opts = calls.at(-1)[1];
        assert.equal('body' in opts, false);
        assert.equal('Content-Type' in opts.headers, false);
    }
}

test('判定模型改写查询后仍按发起时的知识库查找', async () => {
    Object.assign(s, { autoSearch: true, judgeBaseUrl: 'https://mock', judgeModel: 'mock' });
    kb.setChatBoundKbId('first');
    kb.upsertLocalKb('精准关键词', '甲');
    kb.upsertLocalKb('精准关键词', '乙', [], 'second');
    const result = await kb.resolveResearchForMessage('模糊提问', {
        settings: s,
        fetchImpl: async () => {
            kb.setChatBoundKbId('second');
            return answer('{"action":"SEARCH","query":"精准关键词"}');
        },
    });
    assert.equal(result.text, '【精准关键词】甲');
    assert.equal(kb.runtime.lastDebug.kbId, 'first');
});

test('URL、引用、宏清洗与 JSON 判定', () => {
    assert.equal(kb.stripUrlsAndCitations('[正文](https://example.org)[1]【2】{{x}}\n参考来源：abc'), '正文｛｛x｝｝');
    assert.equal(kb.stripUrlsAndCitations('正文 www.example.org'), '正文');
    const block = '<think>skip</think>\x60\x60\x60json\n{"action":"SEARCH","queries":[{"query":"设定","purpose":"背景"}]}\n\x60\x60\x60';
    assert.deepEqual(kb.parseJudgeJson(block), { needSearch: true, query: '设定', purpose: '背景' });
    for (const input of ['{"action":"DONE"}', 'SKIP', '无需联网']) assert.equal(kb.parseJudgeJson(input).needSearch, false);
});

test('清洗楼层、跳过系统消息和过滤无关结果', async () => {
    const raw = '<think>隐藏</think><p>正文</p><UpdateVariable>x</UpdateVariable><details>状态</details><script>x</script>';
    assert.equal(await kb.cleanFloorProse(raw), '正文');
    assert.deepEqual(await kb.collectRecentCleanTurns([{ mes: raw }, { is_system: true, mes: '不要' }], 2), [{ role: 'assistant', content: '正文' }]);
    Object.assign(s, { searchProvider: 'tavily', judgeBaseUrl: 'https://mock', judgeModel: 'mock' });
    const filter = (raw, out) => kb.distillRawSearchResult('作品', '', raw, '', s, async () => answer(out));
    assert.equal(await filter('无关新闻', 'NONE'), '');
    assert.equal(await filter('暂无相关资料', '不应保留'), '');
    assert.equal(await filter('相关摘要', '作品背景[1]'), '作品背景');
});

function mountPanel() {
    const events = {};
    const prompts = [];
    ctx.eventTypes = { CHAT_CHANGED: 'change' };
    ctx.eventSource = { on: (name, fn) => { events[name] = fn; } };
    ctx.setExtensionPrompt = (_, text) => prompts.push(text);
    const elements = {};
    const field = key => elements['st-kbr-' + key];
    elements.extensions_settings = {
        appendChild(panel) {
            for (const [, id] of panel.innerHTML.matchAll(/id="([^"]+)"/g)) {
                elements[id] = {
                    style: {},
                    addEventListener(name, fn) { this['on' + name] = fn; },
                    focus() {}, replaceChildren(first) { this.options = [first]; },
                    add(option) { this.options.push(option); },
                };
            }
        },
    };
    install('document', { createElement: () => ({}), getElementById: id => elements[id] });
    install('window', { confirm: () => true });
    install('Option', class { constructor(text, value) { Object.assign(this, { text, value }); } });
    const require = createRequire(import.meta.url);
    delete require.cache[require.resolve('./index.js')];
    const ui = require('./index.js');
    return { ui, events, field, prompts };
}

test('面板新建、手动同步、切换对话、清空、解绑和延迟召回', async () => {
    const { ui, events, field, prompts } = mountPanel();
    const select = field('chat-kb-select');
    assert.equal(select.options[0].value, '');
    field('new').onclick();
    assert.equal(field('new-cloud').checked, false);
    field('new-id').value = 'custom';
    field('new-name').value = '作品';
    await field('create').onclick();
    assert.equal(select.value, 'custom');
    assert.equal(select.options.at(-1).text, '作品 (custom)');
    const calls = [];
    field('hs-url').value = base;
    field('hs-url').oninput();
    install('fetch', async url => { calls.push(url); return json({}); });
    field('add-btn').onclick();
    field('topic').value = '主题';
    field('summary').value = '专属资料';
    field('entry-save').onclick();
    assert.deepEqual(calls, [banks + '/custom/memories']);
    const chat = [{ is_user: true, mes: '主题' }];
    await ui.stKbResearchInterceptor(chat);
    assert.match(prompts.at(-1), /专属资料/);
    assert.equal(ui.runtime.lastResult.kbId, 'custom');
    let resume;
    install('fetch', () => new Promise(resolve => { resume = resolve; }));
    const pending = ui.stKbResearchInterceptor(chat);
    await new Promise(resolve => setImmediate(resolve));
    field('topic').value = '未提交';
    field('summary').value = '草稿';
    ctx.chatId = 'B';
    ctx.chatMetadata = {};
    events.change();
    assert.equal(ui.runtime.lastResult, null);
    assert.equal(select.value, '');
    assert.equal(field('summary').value, '');
    assert.doesNotMatch(field('kb-list').innerHTML, /专属资料/);
    resume(json({ results: [{ text: '迟到的结果' }] }));
    await pending;
    assert.equal(prompts.at(-1), '');
    assert.equal(ui.runtime.lastResult, null);
    assert.equal(ui.runtime.lastDebug.injectedText, undefined);
    field('hs-url').value = '';
    await ui.stKbResearchInterceptor(chat, 0, null, 'swipe');
    assert.equal(prompts.at(-1), '');
    ui.upsertLocalKb('主题', '公共资料');
    select.onchange({ target: { value: 'custom' } });
    assert.match(field('kb-list').innerHTML, /专属资料/);
    field('clear-btn').onclick();
    assert.deepEqual(ui.loadLocalKb(), []);
    field('unbind').onclick();
    assert.equal(ui.loadLocalKb()[0].summary, '公共资料');
});

const scoped = base + '/v1/api-keys/scoped';
const parent = 'hsk_parent_private';
const child = 'hsk_child_private';
const cloud = () => Object.assign(s, { hindsightUrl: base, hindsightApiKey: parent, autoProvisionChatKb: true });
const issued = { id: 'new', key: child, key_prefix: 'hsk_ch' };

function proxyResponse(status, data, method = 'POST') {
    const resp = json(data, status);
    resp.headers.set('X-ST-KBR-Proxy', '1');
    if (method) resp.headers.set('X-ST-KBR-Method', method);
    return resp;
}

test('新版代理保留上游错误、字段路径和操作名，先脱敏再截断', async () => {
    cloud();
    s.hindsightUseServerProxy = true;
    s.hindsightScopedKeys.other = { apiKey: 'local-secret' };
    for (const [status, data, expected] of [
        [400, { detail: 'invalid ' + parent }, 'invalid [已隐藏]'],
        [422, { detail: [{ loc: ['body', 'allowed_bank_ids', 0], msg: 'invalid local-secret' },
            { loc: ['body'], msg: child }] }, 'allowed_bank_ids.0: invalid [已隐藏]；[已隐藏]'],
        [403, { error: { message: 'no access' } }, 'no access'],
        [502, { error: 'gateway' }, 'gateway'],
        [405, { message: 'unsupported' }, 'unsupported'],
    ]) {
        const mock = async () => proxyResponse(status, data);
        const result = await kb.createHindsightScopedKey('abc', '', s, mock);
        assert.equal(result.needsProxyUpdate, undefined);
        assert.equal(result.status, status);
        assert.equal(result.detail, expected);
        assert.equal(result.message, `签发范围子密钥失败 (HTTP ${status})：${expected}`);
        const connection = await kb.testHindsightConnection(s, mock);
        assert.ok(connection.message.includes(expected));
        assert.doesNotMatch(JSON.stringify([result, connection]), /server-plugin|private|local-secret/);
    }
    const html = await kb.listHindsightBanks(s, async () => new Response('<p>bad  request</p> ' + 'x'.repeat(160) + parent + ' tail', { status: 500 }));
    assert.match(html.detail, /^bad request x+/);
    assert.equal(html.detail.length, 180);
    assert.doesNotMatch(html.detail, /hsk/);
    for (const status of [400, 401, 403, 422, 500, 501, 502]) {
        const res = await kb.listHindsightBanks(s, async () => json({ detail: 'oops' }, status));
        assert.equal(res.needsProxyUpdate, undefined);
        assert.match(res.message, /同步云端记忆库列表失败.*oops/);
    }
    assert.match((await kb.listHindsightBanks(s, async () => json({}))).message, /返回数据格式异常/);
    assert.match((await kb.listHindsightScopedKeys(s, async () => new Response('bad'))).message, /返回数据格式异常/);
    assert.match((await kb.listHindsightBanks(s, async () => { throw Error(parent); })).message, /未收到有效/);
});

test('云端名称、同步选项与子密钥名称只显示一次 ID，轮换添加短后缀', async () => {
    cloud();
    s.autoProvisionChatKb = false;
    for (const remark of ['', ' bank ', undefined]) assert.equal(kb.formatCloudBankName(' bank ', remark), 'bank');
    const label = '角色名 (bank)';
    assert.equal(kb.formatCloudBankName('bank', '角色名'), label);
    assert.equal(kb.formatCloudBankName('bank', label), label);
    const names = [];
    const mock = async (url, opts) => {
        if (opts.body) names.push(JSON.parse(opts.body).name);
        return json(url === scoped ? { ...issued, id: 'key' + names.length } : {});
    };
    await kb.createHindsightBank('bank', label, s, mock);
    assert.equal(s.kbCatalog[0].name, label);
    await kb.createHindsightScopedKey('bank', label, s, mock);
    await kb.rotateHindsightScopedKey('bank', label, s, mock);
    assert.deepEqual(names.slice(0, 2), [label, 'ST - ' + label]);
    assert.match(names[2], /^ST - 角色名 \(bank\) #[a-z0-9]{4,6}$/i);
    const { field } = mountPanel();
    install('fetch', async () => json({ banks: [{ bank_id: 'bank', name: label }] }));
    await field('sync').onclick();
    assert.equal(field('chat-kb-select').options.find(o => o.value === 'bank').text, label);
});

test('重名 400/409 最多重试一次，长 Unicode 名称保留后缀，其他错误不重试', async () => {
    cloud();
    for (const [status, detail, count] of [[400, 'already exists', 2], [409, '重复', 2], [400, 'invalid', 1], [403, 'duplicate', 1]]) {
        const names = [];
        const result = await kb.createHindsightScopedKey('abc', '🧩'.repeat(280), s, async (_, opts) => {
            names.push(JSON.parse(opts.body).name);
            return names.length === 2 && status === 400 ? json(issued) : json({ detail }, status);
        });
        assert.equal(result.ok, count === 2 && status === 400);
        assert.equal(names.length, count);
        assert.ok(names.every(name => Array.from(name).length === 255));
        if (count === 2) assert.match(names[1], / #[a-z0-9]{4,6}$/i);
    }
});

test('删除 Bank 和撤销密钥区分上游 404 与代理故障，兼容两个云端域名', async () => {
    for (const domain of ['hindsight.ai', 'hindsight.vectorize.io']) {
        for (const prefix of ['', 'ui.']) assert.equal(kb.normalizeHindsightUrl('https://' + prefix + domain + '/'), 'https://api.' + domain);
        s.hindsightUrl = 'https://' + domain;
        assert.match((await kb.deleteHindsightBank('abc', s)).message, /主密钥/);
    }
    cloud();
    assert.equal((await kb.deleteHindsightBank('bad/id', s)).ok, false);
    s.hindsightUseServerProxy = true;
    s.hindsightScopedKeys.abc = { keyId: 'id' };
    for (const mock of [async () => json({}, 404), async () => json({}, 405), async () => proxyResponse(404, {}, ''), async () => proxyResponse(200, {}, '')]) {
        assert.ok((await kb.deleteHindsightBank('abc', s, mock)).needsProxyUpdate);
        assert.ok((await kb.revokeHindsightScopedKey('id', s, mock)).needsProxyUpdate);
        assert.ok(s.hindsightScopedKeys.abc);
    }
    const missing = async () => proxyResponse(404, {}, 'DELETE');
    assert.ok((await kb.deleteHindsightBank('abc', s, missing)).notFound);
    assert.ok((await kb.revokeHindsightScopedKey('id', s, missing)).notFound);
    assert.equal(s.hindsightScopedKeys.abc, undefined);
    const denied = await kb.deleteHindsightBank('abc', s, async () => proxyResponse(403, { detail: 'denied' }, 'DELETE'));
    assert.match(denied.message, /删除云端记忆库失败.*403.*denied/);
    let request;
    const ok = await kb.deleteHindsightBank('abc', s, async (_, opts) => {
        request = JSON.parse(opts.body);
        return proxyResponse(200, {}, 'DELETE');
    });
    assert.ok(ok.deletedCloud);
    assert.deepEqual(request, { url: banks + '/abc', method: 'DELETE', apiKey: parent });
});

test('删除先处理云端，仅撤销专属密钥，清除本地桶及跨对话绑定', async () => {
    cloud();
    kb.setChatBoundKbId('abc');
    Object.assign(s.chatKbBindings, { B: 'abc', C: 'other' });
    s.hindsightScopedKeys.abc = { keyId: 'local', apiKey: child };
    kb.runtime.lastResult = { kbId: 'abc' };
    kb.saveLocalKb([{ topic: 'x' }], 'abc');
    kb.saveLocalKb([{ topic: 'y' }], 'other');
    let saves = 0;
    ctx.saveMetadataDebounced = () => saves++;
    const calls = [];
    const fetchImpl = async (url, opts) => {
        calls.push([url, opts.method, opts.body]);
        return json({ keys: [
            { id: 'local', allowed_bank_ids: ['abc'] },
            { id: 'cloud', allowed_bank_ids: ['abc'] },
            { id: 'shared', allowed_bank_ids: ['abc', 'other'] },
            { id: 'other', allowed_bank_ids: ['other'] },
            { id: 'expired', allowed_bank_ids: ['abc'], revoked_at: 'yesterday' },
            { id: 'unknown' },
        ] });
    };
    const result = await kb.deleteKnowledgeBase({ kbId: ' abc ', deleteCloud: true, revokeScopedKeys: true, fetchImpl });
    assert.ok(result.ok && result.deletedCloud && !result.warning);
    assert.equal(result.revokedCount, 2);
    assert.deepEqual(calls, [[banks + '/abc', 'DELETE', undefined], [scoped, 'GET', undefined],
        [scoped + '/local', 'DELETE', undefined], [scoped + '/cloud', 'DELETE', undefined]]);
    assert.deepEqual(JSON.parse(storage.get(v2)), { other: [{ topic: 'y' }] });
    assert.deepEqual(s.chatKbBindings, { A: '', B: '', C: 'other' });
    assert.deepEqual(ctx.chatMetadata[mod], { boundKbId: '' });
    assert.equal(saves, 1);
    assert.equal(kb.runtime.lastResult, null);
    assert.equal(s.hindsightScopedKeys.abc, undefined);
    assert.ok(!s.kbCatalog.some(item => item.id === 'abc'));
    ctx.chatId = 'B';
    ctx.chatMetadata = { [mod]: { boundKbId: 'abc' } };
    assert.equal(kb.getEffectiveKbId(), 'global');
    install('fetch', fetchImpl);
    await kb.stKbResearchInterceptor([{ is_user: true, mes: '测试' }]);
    assert.deepEqual(calls.slice(4).map(c => c[0]), [banks + '/global/memories/recall']);
});

test('云端多库范围覆盖过时的本地记录，列表不可用时也跳过本地多库密钥', async () => {
    cloud();
    for (const listAvailable of [true, false]) {
        s.hindsightScopedKeys.abc = { keyId: 'shared', allowedBankIds: listAvailable ? ['abc'] : ['abc', 'other'] };
        const calls = [];
        const result = await kb.deleteKnowledgeBase({ kbId: 'abc', revokeScopedKeys: true, fetchImpl: async (url, opts) => {
            calls.push([url, opts.method]);
            return json({ keys: [{ id: 'shared', allowed_bank_ids: ['abc', 'other'] }] }, listAvailable ? 200 : 500);
        } });
        assert.deepEqual(calls, [[scoped, 'GET']]);
        assert.equal(result.revokedCount, 0);
        assert.equal(result.warning, !listAvailable);
    }
});

test('云端删除失败保留本地，默认库已不存在时继续清理并报告密钥故障', async () => {
    cloud();
    kb.setChatBoundKbId('global');
    kb.saveLocalKb([{ topic: 'x' }]);
    s.hindsightScopedKeys.global = { keyId: 'old' };
    const before = structuredClone(s);
    const calls = [];
    const options = { kbId: 'global', deleteCloud: true, revokeScopedKeys: true };
    const denied = await kb.deleteKnowledgeBase({ ...options, fetchImpl: async url => {
        calls.push(url);
        return json({ detail: 'denied' }, 403);
    } });
    assert.equal(denied.ok, false);
    assert.deepEqual(calls, [banks + '/global']);
    assert.deepEqual(s, before);
    assert.equal(kb.loadLocalKb().length, 1);
    const result = await kb.deleteKnowledgeBase({ ...options, fetchImpl: async url => json({}, url === banks + '/global' ? 404 : 403) });
    assert.ok(result.ok && result.warning && result.cloudNotFound && !result.deletedCloud);
    assert.match(result.message, /默认.*拉取云端子密钥列表失败.*撤销范围子密钥失败/);
    assert.equal(kb.getEffectiveKbId(), 'global');
    assert.deepEqual(s.kbCatalog, []);
    assert.deepEqual(kb.loadLocalKb(), []);
});

test('删除面板切换时关闭，取消确认不操作，确认后清理云端和本地', async () => {
    cloud();
    s.autoProvisionChatKb = false;
    kb.setChatBoundKbId('abc');
    kb.saveLocalKb([{ topic: 'x' }]);
    const { field, events, ui } = mountPanel();
    const open = () => field('delete-open').onclick();
    const confirm = () => field('delete-confirm').onclick();
    const form = field('delete-form');
    const select = id => field('chat-kb-select').onchange({ target: { value: id } });
    open();
    assert.match(field('delete-target').textContent, /abc.*本地 1 条.*绑定 1/);
    field('new').onclick();
    assert.ok(form.hidden);
    open();
    assert.ok(field('create-form').hidden);
    select('other');
    assert.ok(form.hidden);
    open();
    field('unbind').onclick();
    assert.ok(form.hidden);
    open();
    ctx.chatId = 'B';
    ctx.chatMetadata = {};
    events.change();
    assert.ok(form.hidden);
    const calls = [];
    install('fetch', async url => { calls.push(url); return json({ keys: [] }); });
    await confirm();
    select('abc');
    open();
    assert.ok(!form.hidden && field('del-cloud').checked && field('del-scoped').checked);
    let prompt;
    window.confirm = text => { prompt = text; return false; };
    await confirm();
    assert.match(prompt, /abc.*\n永久删除云端 Bank.*\n永久撤销/);
    assert.deepEqual(calls, []);
    assert.equal(ui.loadLocalKb().length, 1);
    window.confirm = () => true;
    assert.ok((await confirm()).ok);
    assert.deepEqual(calls, [banks + '/abc', scoped]);
    assert.ok(form.hidden);
    assert.deepEqual(ui.loadLocalKb('abc'), []);
    field('hs-url').value = '';
    ui.saveLocalKb([{ topic: 'default' }]);
    open();
    assert.match(field('delete-target').textContent, /全局默认/);
    for (const key of ['del-cloud', 'del-scoped']) {
        assert.ok(field(key + '-row').hidden);
        assert.equal(field(key).checked, false);
    }
    window.confirm = text => { prompt = text; return true; };
    assert.ok((await confirm()).ok);
    assert.match(prompt, /保留云端 Bank.*\n不撤销/);
    assert.deepEqual(calls, [banks + '/abc', scoped]);
    assert.deepEqual(ui.loadLocalKb(), []);
    assert.ok(!s.kbCatalog.some(item => item.id === 'global'));
});

test('静默填充后拉取列表和测试连接分别读取最新主密钥', async () => {
    s.hindsightUrl = base;
    const { field } = mountPanel();
    const calls = [];
    install('fetch', async (url, opts) => {
        calls.push([url, opts.headers.Authorization]);
        return json({ keys: [] });
    });
    field('hs-key').value = ' ' + parent + ' ';
    await field('scoped-fetch').onclick();
    field('hs-key').value = 'hsk_updated_private';
    await field('hs-test').onclick();
    assert.deepEqual(calls, [
        [scoped, 'Bearer ' + parent],
        [banks + '/global/memories/recall', 'Bearer hsk_updated_private'],
    ]);
    assert.equal(field('hs-key-hint').textContent, '已录入主密钥（hsk_upda…，共 19 位）');
});

test('主密钥实时保存，短密钥及误填密码仅显示长度，地址变化刷新警告', () => {
    s.hindsightUrl = base;
    let saves = 0;
    ctx.saveSettingsDebounced = () => saves++;
    const { field } = mountPanel();
    const hint = field('hs-key-hint');
    assert.equal(hint.textContent, '未填写主密钥');
    const before = saves;
    field('hs-key').value = 'hsk_1234567';
    field('hs-key').oninput();
    assert.equal(s.hindsightApiKey, 'hsk_1234567');
    assert.ok(saves > before);
    assert.equal(hint.textContent, '已录入主密钥（共 11 位）');
    field('hs-key').value = 'other-password';
    field('hs-key').onchange();
    assert.equal(hint.textContent, '⚠ 当前录入的密钥不是 hsk_ 开头（共 14 位），请确认未被浏览器自动填充为其他密码');
    field('hs-url').value = 'https://local.example';
    field('hs-url').oninput();
    assert.equal(hint.textContent, '已录入主密钥（共 14 位）');
});

test('官方 Cloud 空密钥不发请求，只有非标准主密钥 401 提醒自动填充', async () => {
    s.hindsightUrl = base;
    s.hindsightApiKey = ' ';
    let calls = 0;
    const unauthorized = async () => { calls++; return json({}, 401); };
    const check = () => kb.testHindsightConnection(s, unauthorized, 'global');
    assert.deepEqual(await check(), { ok: false, message: '请先填写 Hindsight 主密钥（hsk_ 开头）。' });
    assert.equal(calls, 0);
    s.hindsightApiKey = 'other-password';
    const result = await check();
    assert.match(result.message, /HTTP 401.*当前密钥不是 hsk_ 开头，可能被浏览器自动填充，请清空后重新粘贴/);
    assert.doesNotMatch(result.message, /other-password/);
    s.hindsightApiKey = '';
    s.hindsightScopedKeys.global = { apiKey: 'scoped-secret' };
    assert.match((await check()).message, /HTTP 401.*范围子密钥/);
    assert.equal(calls, 2);
    s.useScopedKeys = false;
    s.hindsightUrl = 'http://localhost:8888';
    assert.match((await check()).message, /HTTP 401/);
    assert.equal(calls, 3);
});

test('静默填充后面板一键建库通过代理创建云端 Bank 并签发子密钥', async () => {
    const { ui, field } = mountPanel();
    const id = ui.generateAutoKbId(ctx);
    field('hs-url').value = base;
    field('hs-key').value = parent;
    field('hs-proxy').checked = true;
    field('scoped-days').value = '30';
    const calls = [];
    install('fetch', async (_, opts) => {
        const { method, url, apiKey } = JSON.parse(opts.body);
        calls.push([method, url, apiKey]);
        return json(url === scoped ? issued : {});
    });
    await field('auto-now').onclick();
    assert.deepEqual(calls, [['PUT', banks + '/' + id, parent], ['POST', scoped, parent]]);
    assert.equal(s.scopedKeyExpireDays, 30);
    assert.equal(ui.getEffectiveKbId(), id);
    assert.equal(s.hindsightScopedKeys[id].apiKey, child);
});

test('当前本地库轮换先 PUT 补建 Bank，失败则停止，成功才签发', async () => {
    const id = 'st_rpg_f31e9eea';
    kb.setChatBoundKbId(id);
    const { field } = mountPanel();
    field('hs-url').value = base;
    field('hs-key').value = parent;
    const calls = [];
    install('fetch', async (url, opts) => {
        calls.push([opts.method, url, opts.headers.Authorization]);
        return json(url === scoped ? issued : {}, calls.length === 1 ? 403 : 200);
    });
    const put = ['PUT', banks + '/' + id, 'Bearer ' + parent];
    assert.equal((await field('scoped-rotate').onclick()).ok, false);
    assert.deepEqual(calls, [put]);
    assert.ok((await field('scoped-rotate').onclick()).ok);
    assert.deepEqual(calls, [put, put, ['POST', scoped, 'Bearer ' + parent]]);
    assert.equal(s.hindsightScopedKeys[id].apiKey, child);
});

test('自动 ID 稳定、隔离对话并限制 slug 长度', () => {
    for (const [name2, slug] of [['纯中文', 'chat'], ['../Ab !__ 23中文', 'ab_23'], ['X'.repeat(200), 'x'.repeat(24)]]) {
        const chat = { name2, chatId: 'hello' };
        const id = kb.generateAutoKbId(chat);
        assert.equal(id, `st_${slug}_4f9f2cab`);
        assert.ok(kb.validateKbId(id).ok);
        assert.equal(kb.generateAutoKbId(chat), id);
        assert.notEqual(kb.generateAutoKbId({ ...chat, chatId: '另一场' }), id);
    }
    assert.match(kb.generateAutoKbId({}), /^st_chat_[a-f0-9]{8}$/);
});

test('签发兼容七种明文字段，限制名称、天数与 Bank，缺失明文不覆盖缓存', async () => {
    cloud();
    for (const [i, field] of ['key', 'api_key', 'secret', 'token', 'raw_key', 'data.key', 'data.api_key'].entries()) {
        s.scopedKeyExpireDays = [-2, 0, 1, 6.9, 800, undefined, 365][i];
        let call;
        const res = await kb.createHindsightScopedKey('bank', '甲'.repeat(300), s, async (url, opts) => {
            call = { url, opts };
            const data = field.startsWith('data.') ? { data: { [field.slice(5)]: child } } : { [field]: child };
            return json({ key_id: 'new', key_prefix: 'hsk_ch', ...data });
        });
        assert.equal(call.url, scoped);
        assert.equal(call.opts.method, 'POST');
        assert.equal(call.opts.headers.Authorization, `Bearer ${parent}`);
        const body = JSON.parse(call.opts.body);
        assert.equal(body.name.length, 255);
        assert.equal(body.expires_in_days, [1, 1, 1, 6, 365, 365, 365][i]);
        assert.deepEqual(body.allowed_bank_ids, ['bank']);
        assert.deepEqual(body.metadata, { source: 'st-kb-research', bank_id: 'bank', chat_key: 'A' });
        assert.equal(res.keyInfo.apiKey, child);
        assert.equal(res.keyInfo.keyId, 'new');
        assert.equal(s.hindsightScopedKeys.bank, res.keyInfo);
        assert.match(res.message, /hsk_ch/);
        assert.ok(!res.message.includes(child));
    }
    const prev = s.hindsightScopedKeys.bank;
    for (const data of [{}, { ...issued, allowed_bank_ids: ['other'] }]) {
        assert.equal((await kb.createHindsightScopedKey('bank', '', s, async () => json(data))).ok, false);
        assert.equal(s.hindsightScopedKeys.bank, prev);
    }
});

test('管理面使用主密钥，三种列表、先签后撤、编码 ID、无 body、撤销失败保留新密钥', async () => {
    cloud();
    s.hindsightScopedKeys.bank = { apiKey: child, keyId: 'old/a b' };
    const calls = [];
    let rows = [{ id: 'old/a b' }];
    const mock = async (url, opts) => {
        calls.push({ url, ...opts, cached: s.hindsightScopedKeys.bank?.keyId });
        if (url === banks) return json([]);
        if (opts.method === 'DELETE') return new Response(null, { status: 204 });
        return json(opts.method === 'GET' ? rows : issued);
    };
    await kb.listHindsightBanks(s, mock);
    await kb.createHindsightBank('bank', '', s, mock);
    const items = rows;
    for (rows of [items, { keys: items }, { items }]) {
        assert.deepEqual((await kb.listHindsightScopedKeys(s, mock)).keys, items);
        assert.equal(calls.at(-1).url, scoped);
        assert.equal(calls.at(-1).method, 'GET');
    }
    assert.ok((await kb.rotateHindsightScopedKey('bank', '', s, mock)).ok);
    assert.deepEqual(calls.slice(-2).map(c => [c.method, c.cached]), [['POST', 'old/a b'], ['DELETE', 'new']]);
    assert.equal(calls.at(-1).url, scoped + '/old%2Fa%20b');
    assert.ok(!('body' in calls.at(-1)));
    assert.ok(calls.every(c => c.headers.Authorization === `Bearer ${parent}`));
    const rotated = await kb.rotateHindsightScopedKey('bank', '', s, async (_, opts) =>
        opts.method === 'POST' ? json({ ...issued, id: 'newer' }) : json({}, 500));
    assert.ok(rotated.warning);
    assert.equal(s.hindsightScopedKeys.bank.keyId, 'newer');
    await kb.revokeHindsightScopedKey('newer', s, mock);
    assert.deepEqual(s.hindsightScopedKeys, {});
});

test('召回、沉淀和连接测试按有效期、范围和开关选择密钥，错误回显不泄密', async () => {
    cloud();
    for (const [sub, expected] of [[undefined, parent], [{}, child], [{ allowedBankIds: ['bank'] }, child],
        [{ allowedBankIds: ['else'] }, parent], [{ apiKey: ' ' }, parent], [{ expiresAt: Date.now() - 1 }, parent],
        [{ expiresAt: Date.now() + 30000 }, parent], [{ expiresAt: new Date(Date.now() + 120000).toISOString() }, child],
        [{ disabled: true }, parent]]) {
        s.useScopedKeys = !sub?.disabled;
        s.hindsightScopedKeys.bank = sub && { apiKey: child, keyPrefix: 'hsk_ch', ...sub };
        const calls = [];
        const mock = async (_, opts) => {
            calls.push(opts.headers.Authorization);
            return calls.length === 4 ? json({ detail: child + parent }, 403) : json({});
        };
        await kb.queryHindsight('q', s, mock, 'bank');
        await kb.retainToHindsight('q', 'a', s, mock, 'bank');
        for (const ok of [true, false]) {
            const result = await kb.testHindsightConnection(s, mock, 'bank');
            assert.equal(result.ok, ok);
            assert.match(result.message, expected === child ? /bank.*范围子密钥 hsk_ch/ : /bank.*主密钥/);
            assert.doesNotMatch(result.message, /private/);
        }
        assert.deepEqual(calls, Array(4).fill('Bearer ' + expected));
    }
});

test('建库签发复用同一 Promise，聊天只保存 ID，调试快照过滤输入与响应回显', async () => {
    cloud();
    const calls = [];
    const fetchImpl = async (url, opts) => {
        calls.push([url, opts.method]);
        return json(url === scoped ? issued : {});
    };
    const id = kb.generateAutoKbId(ctx);
    const pending = kb.provisionScopedKbForChat({ ctx, settings: s, fetchImpl });
    assert.equal(kb.provisionScopedKbForChat({ ctx, settings: s, fetchImpl }), pending);
    assert.ok((await pending).ok);
    assert.deepEqual(calls, [[banks + '/' + id, 'PUT'], [scoped, 'POST']]);
    assert.deepEqual(ctx.chatMetadata, { [mod]: { boundKbId: id } });
    await kb.resolveResearchForMessage(parent, { settings: s, fetchImpl: async () => json({ results: [{ text: child }] }) });
    assert.equal(kb.runtime.lastDebug.authMode, 'scoped_key');
    assert.doesNotMatch(JSON.stringify(kb.runtime.lastDebug), /private/);
});

test('云端建库失败或签发 403 保留原绑定，仅成功建库时保留目录项', async () => {
    cloud();
    kb.setChatBoundKbId('old');
    for (const failBank of [true, false]) {
        const res = await kb.provisionScopedKbForChat({ ctx, settings: s, kbId: 'new',
            fetchImpl: async url => json({}, failBank || url === scoped ? 403 : 201) });
        assert.equal(res.ok, false);
        if (!failBank) assert.match(res.message, /已创建.*允许创建范围子密钥/);
        assert.equal(kb.getEffectiveKbId(), 'old');
        assert.equal(s.kbCatalog.some(k => k.id === 'new'), !failBank);
    }
});

test('切走后只写原对话设置，不修改新对话元数据', async () => {
    cloud();
    const pending = kb.provisionScopedKbForChat({ ctx, settings: s, kbId: 'first', fetchImpl: async () => json(issued) });
    ctx.chatId = 'B';
    ctx.chatMetadata = {};
    kb.runtime.chatRevision++;
    assert.ok((await pending).ok);
    assert.deepEqual(s.chatKbBindings, { A: 'first' });
    assert.deepEqual(ctx.chatMetadata, {});
    assert.equal(kb.getEffectiveKbId(), 'global');
});

async function proxyFixture(t) {
    const temp = mkdtempSync(join(tmpdir(), 'st-kbr-'));
    const root = join(temp, 'SillyTavern');
    const plugin = join(root, 'plugins', 'st-kb-research-proxy');
    const extension = join(root, 'data', 'default-user', 'extensions', 'third-party', 'st-kb-research');
    const file = join(extension, 'server-plugin', 'handler.js');
    const require = createRequire(import.meta.url);
    t.after(() => {
        for (const key of Object.keys(require.cache)) {
            if (key.startsWith(temp)) delete require.cache[key];
        }
        rmSync(temp, { recursive: true, force: true });
    });
    mkdirSync(plugin, { recursive: true });
    for (const name of ['index.js', 'package.json']) {
        copyFileSync(new URL('./server-plugin/' + name, import.meta.url), join(plugin, name));
    }
    const previous = process.env.ST_KBR_EXT_ROOT;
    let proxy;
    try {
        process.env.ST_KBR_EXT_ROOT = root;
        proxy = require(plugin);
    } finally {
        if (previous === undefined) delete process.env.ST_KBR_EXT_ROOT;
        else process.env.ST_KBR_EXT_ROOT = previous;
    }
    const routes = {};
    await proxy.init({
        get(path, handler) { routes['GET ' + path] = handler; },
        post(path, handler) { routes['POST ' + path] = handler; },
    });
    async function ping() {
        const headers = {};
        const result = await routes['GET /ping']({}, {
            setHeader(k, v) { headers[k] = v; },
            json(value) { return value; },
        });
        assert.equal(headers['X-ST-KBR-Proxy'], '1');
        return result;
    }
    return { proxy, root, plugin, extension, file, temp, ping, post: routes['POST /hindsight'] };
}

const proxyPing = { ok: true, id: 'st-kb-research-proxy', version: '1.9.2' };
const handlerURL = new URL('./server-plugin/handler.js', import.meta.url);

test('仅安装加载器时内置代理执行全部安全规则，整目录安装可加载本地副本', async t => {
    const { proxy, plugin, ping } = await proxyFixture(t);
    assert.deepEqual(await ping(), { ...proxyPing, source: 'builtin' });
    await checkProxyRules(proxy);
    copyFileSync(handlerURL, join(plugin, 'handler.js'));
    assert.deepEqual(await ping(), { ...proxyPing, source: 'local' });
    await checkProxyRules(proxy);
});

test('代理优先加载扩展，按修改时间热更新，损坏或缺少处理器时回退并可恢复', async t => {
    const { proxy, plugin, extension, file, ping, post } = await proxyFixture(t);
    mkdirSync(join(extension, 'server-plugin'), { recursive: true });
    copyFileSync(handlerURL, file);
    copyFileSync(handlerURL, join(plugin, 'handler.js'));
    assert.deepEqual(await ping(), { ...proxyPing, source: 'extension' });
    await checkProxyRules(proxy);

    let time = 1700000000;
    function update(code) {
        writeFileSync(file, code);
        time += 10;
        utimesSync(file, time, time);
    }
    const next = "let calls = 0; module.exports = { version: '2.0', handleHindsight() { return ++calls; } };";
    update(next);
    assert.equal(await post(), 1);
    assert.deepEqual(await ping(), { ...proxyPing, source: 'extension', version: '2.0' });
    assert.equal(await post(), 2);
    const fallbackWarning = t.mock.method(console, 'warn', () => {});
    for (const broken of ['module.exports = {', 'module.exports = { version: "invalid" };']) {
        update(broken);
        assert.deepEqual(await ping(), { ...proxyPing, source: 'builtin' });
        await checkProxyRules(proxy);
    }
    assert.equal(fallbackWarning.mock.callCount(), 1);
    assert.match(fallbackWarning.mock.calls[0].arguments[0], /使用内置代理/);
    fallbackWarning.mock.restore();
    update(next);
    assert.equal(await post(), 1);
});

test('修改时间相同时仍按路径优先级切换处理器', async t => {
    const { root, plugin, ping } = await proxyFixture(t);
    const suffix = join('extensions', 'third-party', 'st-kb-research', 'server-plugin');
    const directories = [
        plugin,
        join(root, 'data', 'alice', suffix),
        join(root, suffix),
        join(root, 'public', 'scripts', suffix),
        join(root, 'data', 'default-user', suffix),
    ];
    for (const [i, dir] of directories.entries()) {
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'handler.js');
        writeFileSync(file, `module.exports = { version: 'v${i}', handleHindsight() {} };`);
        utimesSync(file, 1700000000, 1700000000);
        assert.deepEqual(await ping(), { ...proxyPing, version: 'v' + i, source: i ? 'extension' : 'local' });
    }
});

test('拒绝经目录链接指向酒馆根目录以外的处理器', async t => {
    const { temp, extension, ping } = await proxyFixture(t);
    const outside = join(temp, 'outside');
    mkdirSync(outside);
    copyFileSync(handlerURL, join(outside, 'handler.js'));
    mkdirSync(extension, { recursive: true });
    symlinkSync(outside, join(extension, 'server-plugin'), 'junction');
    assert.deepEqual(await ping(), { ...proxyPing, source: 'builtin' });
});

test('发送前自动签发并立即使用，显式解绑后保持默认，手动建库可恢复绑定', async () => {
    cloud();
    const calls = [];
    install('fetch', async (url, opts) => {
        calls.push([url, opts.headers.Authorization]);
        return json(url === scoped ? issued : {});
    });
    const chat = [{ is_user: true, mes: '主题' }];
    await kb.stKbResearchInterceptor(chat);
    const id = kb.generateAutoKbId(ctx);
    assert.equal(kb.getEffectiveKbId(), id);
    assert.deepEqual(calls.at(-1), [banks + '/' + id + '/memories/recall', 'Bearer ' + child]);
    kb.setChatBoundKbId('');
    ctx.chatMetadata = {};
    calls.length = 0;
    await kb.stKbResearchInterceptor(chat);
    assert.deepEqual(calls, [[banks + '/global/memories/recall', 'Bearer ' + parent]]);
    await kb.provisionScopedKbForChat({ ctx, settings: s, kbId: 'manual', issueScopedKey: false });
    assert.equal(kb.getEffectiveKbId(), 'manual');
});

test('面板联动、对话事件与发送并发、复制脱敏、云端列表转义与确认撤销', async () => {
    cloud();
    const { ui, events, field } = mountPanel();
    field('new').onclick();
    assert.equal(field('new-scoped').checked, true);
    field('new-cloud').checked = false;
    field('new-cloud').onchange();
    assert.equal(field('new-scoped-row').hidden, true);
    const calls = [];
    install('fetch', async (url, opts) => {
        calls.push(opts.method);
        if (opts.method === 'GET') return json({ keys: [{ id: 'new', name: '<img>', allowed_bank_ids: ['A'] }] });
        if (url === scoped) return json(issued);
        return json({ results: [{ text: child }] });
    });
    events.change();
    await ui.stKbResearchInterceptor([{ is_user: true, mes: parent }]);
    assert.deepEqual(calls, ['PUT', 'POST', 'POST']);
    assert.match(field('binding').textContent, /范围子密钥 hsk_ch/);
    let copied;
    install('navigator', { clipboard: { writeText: text => { copied = text; } } });
    await field('copy-debug').onclick();
    assert.doesNotMatch(copied, /private/);
    await field('scoped-fetch').onclick();
    assert.match(field('scoped-list').innerHTML, /&lt;img&gt;/);
    const click = () => field('scoped-list').onclick({ target: { closest: () => ({ dataset: { id: 'new' } }) } });
    window.confirm = () => false;
    await click();
    assert.equal(calls.at(-1), 'GET');
    window.confirm = () => true;
    await click();
    assert.equal(calls.at(-1), 'DELETE');
    assert.match(field('binding').textContent, /主密钥/);
    assert.match(field('scoped-list').innerHTML, /已撤销/);
    field('unbind').onclick();
    calls.length = 0;
    events.change();
    assert.deepEqual(calls, []);
});

test('自动签发失败时警告并继续召回默认库，quiet 不建库', async () => {
    cloud();
    const calls = [];
    const warnings = [];
    install('toastr', { warning: message => warnings.push(message) });
    install('fetch', async url => {
        calls.push(url);
        return json({}, url === scoped ? 403 : 200);
    });
    const chat = [{ is_user: true, mes: '主题' }];
    await kb.stKbResearchInterceptor(chat, 0, null, 'quiet');
    assert.deepEqual(calls, []);
    await kb.stKbResearchInterceptor(chat);
    assert.match(warnings[0], /允许创建范围子密钥/);
    assert.equal(calls.at(-1), banks + '/global/memories/recall');
    assert.equal(kb.getChatBoundKbId(), '');
});

test('代理封装按管理面和数据面选密钥，撤销省略请求体', async () => {
    cloud();
    s.hindsightUseServerProxy = true;
    s.hindsightScopedKeys.bank = { keyId: 'new', apiKey: child };
    const calls = [];
    const mock = async (_, opts) => {
        calls.push(JSON.parse(opts.body));
        return json({});
    };
    await kb.queryHindsight('q', s, mock, 'bank');
    await kb.revokeHindsightScopedKey('new', s, mock);
    assert.equal(calls[0].apiKey, child);
    assert.deepEqual(calls[1], { url: scoped + '/new', method: 'DELETE', apiKey: parent });
});

test('一键建库期间切走，返回原对话时同步旧的跟随默认标记', async () => {
    cloud();
    s.autoProvisionChatKb = false;
    const { ui, field, events } = mountPanel();
    ui.setChatBoundKbId('');
    const original = ctx.chatMetadata;
    install('fetch', async () => json(issued));
    const pending = field('auto-now').onclick();
    ctx.chatId = 'B';
    ctx.chatMetadata = {};
    events.change();
    await pending;
    assert.deepEqual(ctx.chatMetadata, {});
    assert.deepEqual(original[mod], { boundKbId: '' });
    ctx.chatId = 'A';
    ctx.chatMetadata = original;
    events.change();
    assert.deepEqual(original[mod], { boundKbId: ui.generateAutoKbId(ctx) });
});

test('自动建库期间手动解绑，迟到的结果不覆盖用户选择', async () => {
    cloud();
    const pending = kb.provisionScopedKbForChat({ ctx, settings: s, fetchImpl: async () => json(issued) });
    kb.setChatBoundKbId('');
    assert.equal((await pending).ok, false);
    assert.equal(kb.getEffectiveKbId(), 'global');
    assert.deepEqual(ctx.chatMetadata[mod], { boundKbId: '' });
});

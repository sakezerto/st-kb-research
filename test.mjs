import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import kb from './index.js';
import proxy from './server-plugin/index.js';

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
    for (const name of ['localStorage', 'SillyTavern', 'fetch', 'window', 'document', 'Option', 'StKbResearch', 'stKbResearchInterceptor']) {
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
    Object.assign(s, { hindsightUrl: base, llmBaseUrl: 'https://model', llmModel: 'mock' });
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
        const expected = [[banks + '/bank', 'PUT', { name: '备注' }]];
        if ([404, 405].includes(status)) expected.push([banks, 'POST', { bank_id: 'bank', name: '备注' }]);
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

test('服务端代理白名单、默认方法、请求体与响应头', async () => {
    let route;
    await proxy.init({ get() {}, post(path, handler) { if (path === '/hindsight') route = handler; } });
    const calls = [];
    install('fetch', async (...args) => { calls.push(args); return json({}, 201); });
    async function send(method, url = banks) {
        const headers = {};
        const res = {
            setHeader(key, value) { headers[key] = value; },
            status(code) { this.code = code; return this; },
            json() {}, send() {},
        };
        await route({ body: { method, url, apiKey: ' test ', body: { name: 'a' } } }, res);
        assert.equal(headers['X-ST-KBR-Proxy'], '1');
        return res.code;
    }
    for (const method of ['GET', 'PUT', 'POST', undefined, 'PATCH', 'DELETE']) {
        assert.equal(await send(method), 201);
        const [url, opts] = calls.at(-1);
        assert.equal(url, banks);
        assert.equal(opts.method, method || 'POST');
        assert.equal(opts.headers.Authorization, 'Bearer test');
        if (method === 'GET') assert.equal('body' in opts, false);
        else assert.deepEqual(JSON.parse(opts.body), { name: 'a' });
    }
    assert.equal(await send('GET', base + '.invalid'), 403);
    assert.equal(await send('GET', 'file://localhost/path'), 400);
    for (const method of ['HEAD', 'TRACE', 'CONNECT']) assert.equal(await send(method), 405);
    assert.equal(calls.length, 6);
});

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

test('面板新建、手动同步、切换对话、清空、解绑和延迟召回', async () => {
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
    s.hindsightUrl = base;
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
    s.hindsightUrl = '';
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

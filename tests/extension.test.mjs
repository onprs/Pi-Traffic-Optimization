import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import register from '../src/index.ts';
import { normalizeConfiguration, modelKey, isModelAllowed, isModelEnabled } from '../src/configuration.mjs';

const endpoint = 'https://example.test/v1/responses';
const asMiB = (bytes) => `${(bytes / 1048576).toFixed(3)} MiB`;

async function harness(options = {}) {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const statuses = [];
  const notices = [];
  let activeTools = options.activeTools;
  const ctx = {
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? 'rpc',
    model: options.model ?? { baseUrl: 'https://example.test/v1', provider: 'test', id: 'test', api: 'openai-responses' },
    modelRegistry: options.modelRegistry,
    getContextUsage: () => ({ tokens: 1 }),
    ui: {
      setStatus: (key, value) => { assert.equal(key, '00-traffic-optimization'); statuses.push(value); },
      notify: (...args) => notices.push(args),
      ...(options.select ? { select: options.select } : {}),
    },
  };
  await register({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
    ...(activeTools !== undefined ? { getActiveTools: () => activeTools } : {}),
  });
  return {
    ctx, statuses, notices, tools, command: commands.get('traffic-opt'),
    setModel: (next) => { ctx.model = next; },
    setActiveTools: (next) => { activeTools = next; },
    emit: (event, value = {}) => handlers.get(event)?.(value, ctx),
  };
}

function payloadFor(messages) {
  const image = messages[0].content[1];
  return { input: [{ role: 'user', content: [
    { type: 'input_text', text: '测试' },
    { type: 'input_image', image_url: `data:${image.mimeType};base64,${image.data}` },
  ] }], tools: [] };
}

test('无请求的 Pi 会话不生成空报告', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-empty-'));
  const originalConfig = process.env.PI_TRAFFIC_OPT_CONFIG_PATH;
  const originalReport = process.env.PI_TRAFFIC_OPT_REPORT_DIR;
  const originalArchive = process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR;
  const originalCache = process.env.PI_TRAFFIC_OPT_CACHE_DIR;
  const originalFetch = globalThis.fetch;
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = join(dir, 'config.json');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = join(dir, 'reports');
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  try {
    const app = await harness();
    await app.emit('session_start');
    await app.emit('session_shutdown');
    assert.equal(globalThis.fetch, originalFetch);
    assert.equal(existsSync(join(dir, 'reports')), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalConfig === undefined) delete process.env.PI_TRAFFIC_OPT_CONFIG_PATH;
    else process.env.PI_TRAFFIC_OPT_CONFIG_PATH = originalConfig;
    if (originalReport === undefined) delete process.env.PI_TRAFFIC_OPT_REPORT_DIR;
    else process.env.PI_TRAFFIC_OPT_REPORT_DIR = originalReport;
    if (originalArchive === undefined) delete process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR;
    else process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = originalArchive;
    if (originalCache === undefined) delete process.env.PI_TRAFFIC_OPT_CACHE_DIR;
    else process.env.PI_TRAFFIC_OPT_CACHE_DIR = originalCache;
    await rm(dir, { recursive: true, force: true });
  }
});

test('统一开关、补全、图片优化和实际请求统计在同一扩展中工作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-opt-'));
  const previousEnv = Object.fromEntries(['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR']
    .map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const config = join(dir, 'config.json');
  const report = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = config;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = report;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  await writeFile(config, JSON.stringify({ enabled: true, skipBelowKB: 0, cache: { enabled: false }, logging: 'off' }));
  let networkCalls = 0;
  const originalFetch = async () => { networkCalls++; return new Response('{}', { status: 200 }); };
  globalThis.fetch = originalFetch;
  try {
    const app = await harness();
    assert.ok(app.command);
    assert.deepEqual(
      app.command.getArgumentCompletions('clear')?.map(item => item.value),
      ['clear-cache'],
    );
    assert.deepEqual(
      app.command.getArgumentCompletions('o')?.map(item => item.value),
      ['on', 'off'],
    );
    assert.equal(app.command.getArgumentCompletions('开'), null);
    await app.emit('session_start');
    assert.notEqual(globalThis.fetch, originalFetch);
    assert.match(app.statuses.at(-1), /^累计上传 0.000 MiB \| 当前 0.000 MiB \| 图片压缩率 0.0%$/);

    const raw = Buffer.alloc(500 * 500 * 3);
    let seed = 123;
    for (let i = 0; i < raw.length; i++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      raw[i] = seed & 255;
    }
    const original = (await sharp(raw, { raw: { width: 500, height: 500, channels: 3 } }).png().toBuffer()).toString('base64');
    const messages = [{ role: 'user', content: [{ type: 'text', text: '测试' }, { type: 'image', mimeType: 'image/png', data: original }] }];
    const transformed = await app.emit('context_with_system', { messages });
    assert.equal(messages[0].content[1].data, original);
    assert.equal(transformed.messages[0].content[1].mimeType, 'image/webp');
    const optimizedBytes = Buffer.from(transformed.messages[0].content[1].data, 'base64').length;
    const originalBytes = Buffer.from(original, 'base64').length;
    assert.ok(optimizedBytes < originalBytes);
    const payload = payloadFor(transformed.messages);
    app.emit('before_provider_request', { payload });
    await globalThis.fetch('https://example.test/v1/other', { method: 'POST', body: '{}' });
    const body = JSON.stringify(payload);
    await globalThis.fetch(endpoint, { method: 'POST', body });
    await globalThis.fetch(endpoint, { method: 'POST', body });
    await app.emit('after_provider_response', { status: 200 });
    await app.emit('message_end', { message: { role: 'assistant', usage: { input: 1, cacheRead: 0, cacheWrite: 0 } } });
    await app.emit('agent_settled');
    const summary = JSON.parse(await readFile(join(report, 'summary.json'), 'utf8'));
    const bytes = Buffer.byteLength(body);
    assert.equal(summary.request_count, 2);
    assert.equal(summary.total_upload_bytes, bytes * 2);
    assert.equal(summary.images_bytes, transformed.messages[0].content[1].data.length * 2);
    assert.equal(summary.requests[0].response_status, 200);
    assert.equal(summary.requests[0].context_tokens, null);
    assert.equal(summary.requests[1].response_status, 200);
    assert.equal(summary.requests[1].context_tokens, 1);
    assert.match(app.statuses.at(-1), new RegExp(`累计上传 ${asMiB(bytes * 2)} \\| 当前 ${asMiB(bytes)}`));
    assert.match(app.statuses.at(-1), new RegExp(`图片压缩率 ${((originalBytes - optimizedBytes) / originalBytes * 100).toFixed(1)}%`));
    const imageRate = app.statuses.at(-1).match(/图片压缩率 ([\d.]+%)/)[1];
    await app.emit('context_with_system', { messages });
    const textOnly = { input: [{ role: 'user', content: '纯文本' }], tools: [] };
    app.emit('before_provider_request', { payload: textOnly });
    await globalThis.fetch(endpoint, { method: 'POST', body: JSON.stringify(textOnly) });
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${imageRate}`));

    await app.command.handler('off', app.ctx);
    assert.equal(JSON.parse(await readFile(config, 'utf8')).enabled, false);
    assert.equal(JSON.parse(await readFile(config, 'utf8')).skipBelowKB, 0);
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false, '关闭优化后状态栏应仅显示流量统计');
    assert.match(app.statuses.at(-1), /^累计上传 [\d.]+ MiB \| 当前 [\d.]+ MiB$/);
    assert.match(app.notices.at(-1)[0], /已关闭/);
    assert.equal(await app.emit('context_with_system', { messages }), undefined);
    await globalThis.fetch(endpoint, { method: 'POST', body });
    await app.emit('agent_settled');
    assert.equal((await readFile(join(report, 'summary.json'), 'utf8')).includes('"request_count": 3'), true);
    await app.command.handler('on', app.ctx);
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${imageRate}`), '重新启用后状态栏应恢复显示图片压缩率');
    const again = await app.emit('context_with_system', { messages });
    assert.equal(again.messages[0].content[1].mimeType, 'image/webp');
    const next = payloadFor(again.messages);
    app.emit('before_provider_request', { payload: next });
    await globalThis.fetch(endpoint, { method: 'POST', body: JSON.stringify(next) });
    await app.emit('agent_settled');
    assert.equal(JSON.parse(await readFile(join(report, 'summary.json'), 'utf8')).request_count, 4);
    await app.command.handler('stats', app.ctx);
    assert.match(app.notices.at(-1)[0], /累计上传/);
    await app.command.handler('clear-cache', app.ctx);
    assert.equal(app.notices.at(-1)[0], '图片缓存已清理');
    await app.command.handler('off', app.ctx);
    await app.emit('session_shutdown');
    assert.equal(globalThis.fetch, originalFetch);
    assert.equal(app.statuses.at(-1), undefined);
    assert.equal(networkCalls, 6);

    const restarted = await harness();
    await restarted.emit('session_start');
    assert.match(restarted.statuses.at(-1), /^累计上传 0.000 MiB \| 当前 0.000 MiB$/);
    await restarted.emit('session_shutdown');
    assert.equal(globalThis.fetch, originalFetch);
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('未指定路径时配置写入 Pi 配置目录，包目录保持只读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-agent-'));
  const keys = ['PI_CODING_AGENT_DIR', 'PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  for (const key of keys) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  try {
    const app = await harness();
    await app.command.handler('off', app.ctx);
    const config = JSON.parse(await readFile(join(dir, 'agent', 'traffic-optimization', 'config.json'), 'utf8'));
    assert.equal(config.enabled, false);
    assert.equal(existsSync(new URL('../src/config.json', import.meta.url)), false);
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('antigravity-acp 适配：直接载荷观测、宿主 MCP 工具结果回传、增量图片压缩率与 agy-tools 模式保护', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-acp-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const config = join(dir, 'config.json');
  const report = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = config;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = report;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  await writeFile(config, JSON.stringify({ enabled: true, skipBelowKB: 0, cache: { enabled: false }, logging: 'off' }));
  const makeNoisePng = async (seedInit, size) => {
    const raw = Buffer.alloc(size * size * 3);
    let seed = seedInit;
    for (let i = 0; i < raw.length; i++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      raw[i] = seed & 255;
    }
    return sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  };
  try {
    const app = await harness({
      model: { baseUrl: 'acp://antigravity-cli', provider: 'antigravity', id: 'gemini-4-neon', api: 'antigravity-acp', contextWindow: 1000000 },
      activeTools: ['read', 'bash', 'context_recall'],
    });
    await app.emit('session_start');
    const pngA = await makeNoisePng(17, 260);
    const pngB = await makeNoisePng(99, 320);

    // 轮次 1：用户发送图片 A，走 before_provider_request (acp-stdio) + after_provider_response + toolUse
    const step1Messages = [{ role: 'user', content: [{ type: 'text', text: '分析图A' }, { type: 'image', data: pngA.toString('base64'), mimeType: 'image/png' }] }];
    const step1Out = await app.emit('context_with_system', { messages: step1Messages });
    const imgAOpt = step1Out.messages[0].content[1];
    assert.equal(imgAOpt.mimeType, 'image/webp');
    const optABytes = Buffer.from(imgAOpt.data, 'base64').length;
    const step1Payload = { sessionId: 'agy-1', prompt: [{ type: 'text', text: '分析图A' }, { type: 'image', data: imgAOpt.data, mimeType: imgAOpt.mimeType }] };
    app.emit('before_provider_request', { payload: step1Payload });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-1' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'toolUse', usage: { input: 100, cacheRead: 20, cacheWrite: 0 } } });
    const expectedRate1 = `${((pngA.length - optABytes) / pngA.length * 100).toFixed(1)}%`;
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${expectedRate1}`), `首轮压缩率应精确: ${app.statuses.at(-1)}`);

    // 轮次 2（活跃热会话内 MCP 回传）：历史仍含图片 A，新增 agy_mcp_ read 工具返回图片 B，无 before_provider_request
    const step2Messages = [
      ...step1Messages,
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_001', name: 'read', arguments: { path: 'b.png' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_001', toolName: 'read', isError: false,
        content: [{ type: 'text', text: '已读取图片B' }, { type: 'image', data: pngB.toString('base64'), mimeType: 'image/png' }] },
    ];
    const step2Out = await app.emit('context_with_system', { messages: step2Messages });
    const imgBOpt = step2Out.messages[2].content[1];
    assert.equal(imgBOpt.mimeType, 'image/webp');
    const optBBytes = Buffer.from(imgBOpt.data, 'base64').length;
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 140, cacheRead: 100, cacheWrite: 0 } } });
    // 累计压缩率应精确为 (A+B) 而非 (A+A+B)
    const expectedRate2 = `${((pngA.length + pngB.length - optABytes - optBBytes) / (pngA.length + pngB.length) * 100).toFixed(1)}%`;
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${expectedRate2}`), `增量回传压缩率不应重复计入旧图A: ${app.statuses.at(-1)}`);

    // 轮次 3：增量纯文本追问（历史仍含 A 与 B，但 prompt 只发送纯文本），图片压缩率保持不变
    await app.emit('context_with_system', { messages: [...step2Messages, { role: 'user', content: '继续总结' }] });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-1', prompt: [{ type: 'text', text: '继续总结' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-1' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 20, cacheRead: 260, cacheWrite: 0 } } });
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${expectedRate2}`));

    // 轮次 4：agy-tools 模式（context_recall 未激活，镜像工具 agy_read 不触发 acp-mcp-result）
    app.setActiveTools(['agy_read', 'agy_edit', 'agy_bash']);
    const agyToolsMessages = [
      { role: 'user', content: '查看结果' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'native_call_1', name: 'agy_read', arguments: { path: 'a.ts' } }] },
      { role: 'toolResult', toolCallId: 'native_call_1', toolName: 'agy_read', isError: false, content: [{ type: 'text', text: 'x'.repeat(8000) }] },
    ];
    const agyOut = await app.emit('context_with_system', { messages: agyToolsMessages });
    assert.equal(agyOut.messages[2].content[0].text.length, 8000, 'context_recall 未激活时不应投影');
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 50, cacheRead: 200, cacheWrite: 0 } } });
    await app.command.handler('context', app.ctx);
    assert.equal(JSON.parse(app.notices.at(-1)[0]).lastProjection.skipped, 'recall_inactive');

    await app.emit('agent_settled');
    const summary = JSON.parse(await readFile(join(report, 'summary.json'), 'utf8'));
    assert.equal(summary.request_count, 3, '应记录 2 次 acp-stdio + 1 次 acp-mcp-result，不含 agy_read 镜像步');
    assert.deepEqual(summary.requests.map(r => r.transport), ['acp-stdio', 'acp-mcp-result', 'acp-stdio']);
    assert.deepEqual(summary.requests.map(r => r.response_status), [200, 200, 200]);
    assert.deepEqual(summary.requests.map(r => r.context_tokens), [120, 240, 280]);
    assert.equal(summary.requests[0].endpoint, 'acp://antigravity-cli');
    assert.equal(summary.requests[1].endpoint, 'acp://antigravity-cli/mcp-result');

    // 轮次 5：有状态热轮次中途触发 GC 时不应用未瘦身的后端 usage 污染 calibrationFactor，待下一轮 acp-stdio 重建后恢复校准
    app.setActiveTools(['read', 'bash', 'context_recall']);
    await app.command.handler('gc', app.ctx);
    const bigText = '中'.repeat(24000);
    const gcMessages = [
      { role: 'user', content: '分析大文件' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_old', name: 'read', arguments: { path: 'old.txt' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_old', toolName: 'read', isError: false, content: [{ type: 'text', text: bigText }] },
      ...Array.from({ length: 5 }, (_, idx) => ([
        { role: 'user', content: `追问${idx}` },
        { role: 'assistant', content: [{ type: 'text', text: '答复' }] },
      ])).flat(),
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_hot', name: 'read', arguments: { path: 'hot.txt' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_hot', toolName: 'read', isError: false, content: [{ type: 'text', text: bigText }] },
    ];
    await app.emit('context_with_system', { messages: gcMessages });
    // 热轮次无 before_provider_request，后端仍上报未瘦身的 60000 tokens
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'toolUse', usage: { input: 10000, cacheRead: 50000, cacheWrite: 0 } } });
    await app.command.handler('context', app.ctx);
    assert.equal(JSON.parse(app.notices.at(-1)[0]).lastProjection.calibrationFactor, 1, '热轮次中途 GC 不应被未瘦身后端 usage 拉高校准系数');
    // 紧接着同一热轮次的下一步也应保持不污染
    await app.emit('context_with_system', { messages: gcMessages });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 10000, cacheRead: 50000, cacheWrite: 0 } } });
    await app.command.handler('context', app.ctx);
    assert.equal(JSON.parse(app.notices.at(-1)[0]).lastProjection.calibrationFactor, 1);
    // 紧接着复用同一旧 sessionId（且显式返回 x-acp-projection-synced=0）时，继续跳过失真校准
    await app.emit('context_with_system', { messages: [...gcMessages, { role: 'user', content: '复用旧会话' }] });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-1', prompt: [{ type: 'text', text: '复用旧会话' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-1', 'x-acp-projection-synced': '0' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 10000, cacheRead: 50000, cacheWrite: 0 } } });
    await app.command.handler('context', app.ctx);
    assert.equal(JSON.parse(app.notices.at(-1)[0]).lastProjection.calibrationFactor, 1, '复用未瘦身旧会话时不得清零脱节保护');

    // 下一新用户轮次切换新 sessionId 并返回 x-acp-projection-synced=1 后，恢复正常动态校准
    await app.emit('context_with_system', { messages: [...gcMessages, { role: 'user', content: '下一轮' }] });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-2', prompt: [{ type: 'text', text: '下一轮' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-2', 'x-acp-projection-synced': '1' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 10000, cacheRead: 35000, cacheWrite: 0 } } });
    await app.emit('context_with_system', { messages: [...gcMessages, { role: 'user', content: '确认校准' }] });
    await app.command.handler('context', app.ctx);
    assert.ok(JSON.parse(app.notices.at(-1)[0]).lastProjection.calibrationFactor > 1.2, '同步重建后应恢复正常动态校准');

    // 工具边界 steer 切入：经 after_provider_response(x-acp-transport=acp-mcp-result) 记账工具回传，随后再记账 steer session/prompt
    const steerMessages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_steer_1', name: 'read', arguments: { path: 'a.ts' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_steer_1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'steer 前工具输出' }] },
      { role: 'user', content: '转向新指令' },
    ];
    await app.emit('context_with_system', { messages: steerMessages });
    app.emit('after_provider_response', {
      status: 200,
      headers: { 'x-acp-session-id': 'agy-2', 'x-acp-transport': 'acp-mcp-result', 'x-acp-settled-mcp-ids': 'agy_mcp_steer_1' },
    });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-2', prompt: [{ type: 'text', text: '转向新指令' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-2', 'x-acp-projection-synced': '1' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 500, cacheRead: 0, cacheWrite: 0 } } });

    // MCP 回传后上游返回 429 error：仍保留已发出的 acp-mcp-result 记录并标注状态 429
    const errMcpMessages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_err_1', name: 'read', arguments: { path: 'b.ts' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_err_1', toolName: 'read', isError: false, content: [{ type: 'text', text: '触发限流的工具输出' }] },
    ];
    await app.emit('context_with_system', { messages: errMcpMessages });
    app.emit('after_provider_response', {
      status: 200,
      headers: { 'x-acp-session-id': 'agy-2', 'x-acp-transport': 'acp-mcp-result', 'x-acp-settled-mcp-ids': 'agy_mcp_err_1' },
    });
    await app.emit('message_end', {
      message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'error', errorMessage: 'Antigravity quota exhausted (429): limit', usage: { input: 0, cacheRead: 0, cacheWrite: 0 } },
    });

    // 辅助请求（x-acp-auxiliary=1）记入流量报告但不压入主会话 waiting 队列
    app.emit('before_provider_request', { payload: { sessionId: 'agy-aux-1', prompt: [{ type: 'text', text: '<task_instructions>\ncompact\n</task_instructions>' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-aux-1', 'x-acp-auxiliary': '1' } });

    // model_select 清理瞬态请求状态，避免误记上一轮残余 continuation
    await app.emit('context_with_system', { messages: step2Messages });
    await app.emit('model_select');
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 10, cacheRead: 0, cacheWrite: 0 } } });
    await app.emit('agent_settled');
    const summaryAfter = JSON.parse(await readFile(join(report, 'summary.json'), 'utf8'));
    assert.equal(summaryAfter.request_count, 11, '应精确记录旧会话复用、重建、steer 切入双记账、429 错误 MCP 与辅助请求且不误记残留');
    assert.ok(summaryAfter.requests.some((r) => r.transport === 'acp-mcp-result' && r.response_status === 429));
    assert.ok(summaryAfter.requests.some((r) => r.transport === 'acp-stdio' && r.system_bytes > 0));
    await app.emit('session_shutdown');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('antigravity-acp 延迟大图投递（x-acp-mcp-images-deferred）防重计且精确计算压缩率', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-acp-deferred-'));
  const report = join(dir, 'reports');
  const previousEnv = {
    PI_TRAFFIC_OPT_CONFIG_PATH: process.env.PI_TRAFFIC_OPT_CONFIG_PATH,
    PI_TRAFFIC_OPT_REPORT_DIR: process.env.PI_TRAFFIC_OPT_REPORT_DIR,
    PI_TRAFFIC_OPT_ARCHIVE_DIR: process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR,
    PI_TRAFFIC_OPT_CACHE_DIR: process.env.PI_TRAFFIC_OPT_CACHE_DIR,
  };
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = join(dir, 'config.json');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = report;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  try {
    // 生成 1 张高熵大图（压缩后仍 > 9,600B）与 1 张极小纯色图（<= 9,600B）
    const width = 256;
    const height = 256;
    const noise = Buffer.alloc(width * height * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 73 + ((i >> 3) ^ (i * 17))) & 0xff;
    const bigPng = await sharp(noise, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    const smallPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 180, b: 60 } } }).png().toBuffer();

    const app = await harness({
      model: { baseUrl: 'acp://antigravity-cli', provider: 'antigravity', id: 'gemini-4-neon', api: 'antigravity-acp', contextWindow: 1000000 },
      activeTools: ['read', 'context_recall'],
    });
    await app.emit('session_start');

    const messages = [
      { role: 'user', content: '读取大小两张图片' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_img_mix', name: 'read', arguments: { path: 'mix.png' } }] },
      {
        role: 'toolResult',
        toolCallId: 'agy_mcp_img_mix',
        toolName: 'read',
        isError: false,
        content: [
          { type: 'text', text: 'Read image files' },
          { type: 'image', data: smallPng.toString('base64'), mimeType: 'image/png' },
          { type: 'image', data: bigPng.toString('base64'), mimeType: 'image/png' },
        ],
      },
    ];
    const transformed = await app.emit('context_with_system', { messages });
    const toolContent = transformed.messages[2].content;
    const optSmall = toolContent[1];
    const optBig = toolContent[2];
    const smallOptBytes = Buffer.byteLength(optSmall.data, 'base64');
    const bigOptBytes = Buffer.byteLength(optBig.data, 'base64');
    assert.ok(smallOptBytes <= 9600, `小图应 <= 9600B，实际=${smallOptBytes}`);
    assert.ok(bigOptBytes > 9600, `大图压缩后仍应 > 9600B 以触发延迟投递，实际=${bigOptBytes}`);

    // 1. 宿主 MCP 结算：携带 x-acp-mcp-images-deferred: "9600"，acp-mcp-result 应仅计入小图、排除大图
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-session-id': 'agy-deferred-1',
        'x-acp-transport': 'acp-mcp-result',
        'x-acp-settled-mcp-ids': 'agy_mcp_img_mix',
        'x-acp-projection-synced': '1',
        'x-acp-mcp-images-deferred': '9600',
      },
    });

    // 2. 紧随其后的同会话多模态 session/prompt 投递大图
    app.emit('before_provider_request', {
      payload: {
        sessionId: 'agy-deferred-1',
        prompt: [
          { type: 'text', text: '<tool_result id="agy_mcp_img_mix" tool="read" status="ok">\n[Attached 1 image(s) from tool "read" delivered via multimodal prompt]\n</tool_result>' },
          { type: 'image', data: optBig.data, mimeType: optBig.mimeType },
          { type: 'text', text: 'Please inspect the attached tool result image(s) above and continue.' },
        ],
      },
    });
    app.emit('after_provider_response', {
      status: 200,
      headers: { 'x-acp-session-id': 'agy-deferred-1', 'x-acp-projection-synced': '1' },
    });
    await app.emit('message_end', {
      message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 2000, cacheRead: 1000, cacheWrite: 0 } },
    });
    await app.emit('agent_settled');

    const summary = JSON.parse(await readFile(join(report, 'summary.json'), 'utf8'));
    assert.equal(summary.request_count, 2);
    assert.deepEqual(summary.requests.map((r) => r.transport), ['acp-mcp-result', 'acp-stdio']);
    assert.equal(summary.requests[0].image_count, 1, 'acp-mcp-result 应仅计入未延迟的小图');
    assert.equal(summary.requests[0].image_decoded_bytes, smallOptBytes);
    assert.equal(summary.requests[1].image_count, 1, 'acp-stdio 应计入延迟投递的大图');
    assert.equal(summary.requests[1].image_decoded_bytes, bigOptBytes);
    assert.equal(summary.image_occurrences, 2, '总图片出现次数不得重复计入延迟大图');
    assert.equal(summary.image_decoded_bytes, smallOptBytes + bigOptBytes);
    assert.deepEqual(
      summary.image_details.map((d) => ({ source: d.source_type, tool: d.tool_name, bytes: d.decoded_bytes })),
      [
        { source: 'toolResult/read image', tool: 'read', bytes: smallOptBytes },
        { source: 'toolResult/read image', tool: 'read', bytes: bigOptBytes },
      ],
    );
    const expectedSavedPct = (((bigPng.length + smallPng.length) - (bigOptBytes + smallOptBytes)) / (bigPng.length + smallPng.length) * 100).toFixed(1);
    assert.ok(app.statuses.at(-1)?.includes(`图片压缩率 ${expectedSavedPct}%`), `状态栏压缩率应为 ${expectedSavedPct}%，实际: ${app.statuses.at(-1)}`);
    await app.emit('session_shutdown');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('antigravity-acp 上游全量快照（acp-upstream）替换本地增量、防切片重计、支持切入抢跑与无快照回退', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-acp-upstream-'));
  const report = join(dir, 'reports');
  const previousEnv = {
    PI_TRAFFIC_OPT_CONFIG_PATH: process.env.PI_TRAFFIC_OPT_CONFIG_PATH,
    PI_TRAFFIC_OPT_REPORT_DIR: process.env.PI_TRAFFIC_OPT_REPORT_DIR,
    PI_TRAFFIC_OPT_ARCHIVE_DIR: process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR,
    PI_TRAFFIC_OPT_CACHE_DIR: process.env.PI_TRAFFIC_OPT_CACHE_DIR,
  };
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = join(dir, 'config.json');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = report;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  await writeFile(process.env.PI_TRAFFIC_OPT_CONFIG_PATH, JSON.stringify({ enabled: true, skipBelowKB: 0, cache: { enabled: false }, logging: 'off' }));
  try {
    const raw = Buffer.alloc(240 * 240 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 53 + ((i >> 2) ^ (i * 19))) & 0xff;
    const pngImg = await sharp(raw, { raw: { width: 240, height: 240, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();

    const app = await harness({
      model: { baseUrl: 'acp://antigravity-cli', provider: 'antigravity', id: 'gemini-4-neon', api: 'antigravity-acp', contextWindow: 1000000 },
      activeTools: ['read', 'bash', 'context_recall'],
    });
    await app.emit('session_start');

    // 轮次 1：发送大图（本地增量仅 ~60KB，真实上游全量快照 200KB）；x-acp-upstream-pending=1 暂不记本地增量，由 acp-upstream 一次性落账
    const msg1 = [{ role: 'user', content: [{ type: 'text', text: '分析这张图' }, { type: 'image', data: pngImg.toString('base64'), mimeType: 'image/png' }] }];
    const out1 = await app.emit('context_with_system', { messages: msg1 });
    const optImg = out1.messages[0].content[1];
    const optBytes = Buffer.byteLength(optImg.data, 'base64');
    const optB64Bytes = optImg.data.length;
    const optHash = createHash('sha256').update(optImg.data, 'base64').digest('hex');

    const statusCountBefore = app.statuses.length;
    app.emit('before_provider_request', { payload: { sessionId: 'agy-up-1', prompt: [{ type: 'text', text: '分析这张图' }, { type: 'image', data: optImg.data, mimeType: optImg.mimeType }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-1', 'x-acp-projection-synced': '1', 'x-acp-upstream-pending': '1' } });
    assert.equal(app.statuses.length, statusCountBefore, '收到 x-acp-upstream-pending=1 后在 acp-upstream 到达前不应先落本地增量假账');

    const snap1 = {
      genIdx: 0,
      total_payload_bytes: 200000 + optB64Bytes,
      json_payload_bytes: 200000 + optB64Bytes,
      system_bytes: 30000,
      user_text_bytes: 1000,
      assistant_text_bytes: 0,
      tool_call_bytes: 0,
      tool_result_bytes: 150000,
      image_payload_bytes: optB64Bytes,
      image_decoded_bytes: optBytes,
      tool_schema_bytes: 15000,
      opaque_reasoning_bytes: 0,
      other_bytes: 4000,
      text_content_utf8_bytes: 181000,
      image_count: 1,
      images: [{ image_hash: optHash, mime_type: 'image/webp', decoded_bytes: optBytes, base64_bytes: optB64Bytes, image_payload_bytes: optB64Bytes, source_type: 'user image', tool_name: '' }],
      results: [],
    };
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-session-id': 'agy-up-1',
        'x-acp-transport': 'acp-upstream',
        'x-acp-projection-synced': '1',
        // 旧桥接可能用代次数标记多次请求，却只带最后一条快照。
        'x-acp-upstream-gen-count': '3',
        'x-acp-upstream-snapshot': JSON.stringify(snap1),
      },
    });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'toolUse', usage: { input: 5000, cacheRead: 40000, cacheWrite: 0 } } });
    assert.ok(app.statuses.at(-1)?.includes(`当前 ${asMiB(snap1.total_payload_bytes)}`), `状态栏当前应显示上游全量: ${app.statuses.at(-1)}`);

    // 轮次 2：同一次生成的第 2 个顺序工具（x-acp-transport=acp-upstream-reused），不得重复累加外网流量
    const msg2 = [
      { role: 'user', content: '历史图片已被归档，仅纯文本追问' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'agy_mcp_seq_1', name: 'bash', arguments: { command: 'echo ok' } }] },
      { role: 'toolResult', toolCallId: 'agy_mcp_seq_1', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'ok' }] },
    ];
    await app.emit('context_with_system', { messages: msg2 });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-1', 'x-acp-transport': 'acp-mcp-result', 'x-acp-settled-mcp-ids': 'agy_mcp_seq_1', 'x-acp-upstream-pending': '1' } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-1', 'x-acp-transport': 'acp-upstream-reused', 'x-acp-projection-synced': '1' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'toolUse', usage: { input: 100, cacheRead: 900, cacheWrite: 0 } } });

    // 轮次 3：先暂存切入前的 MCP 回传，再记录抢跑取消的代次，最后用切入后的快照替换本地载荷。
    await app.emit('context_with_system', { messages: [...msg2, { role: 'user', content: '切入继续' }] });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-1', 'x-acp-transport': 'acp-mcp-result', 'x-acp-settled-mcp-ids': 'agy_mcp_seq_1', 'x-acp-mcp-cutin': '1', 'x-acp-upstream-pending': '1' } });
    const detachedSnap = {
      genIdx: 1,
      total_payload_bytes: 12000,
      json_payload_bytes: 12000,
      system_bytes: 2000, user_text_bytes: 500, assistant_text_bytes: 500, tool_call_bytes: 500,
      tool_result_bytes: 500, image_payload_bytes: 0, image_decoded_bytes: 0, tool_schema_bytes: 7000,
      opaque_reasoning_bytes: 0, other_bytes: 1000, text_content_utf8_bytes: 4000, image_count: 0, images: [], results: [],
    };
    app.emit('after_provider_response', {
      status: 499,
      headers: {
        'x-acp-session-id': 'agy-up-1',
        'x-acp-transport': 'acp-upstream',
        'x-acp-upstream-detached': '1',
        'x-acp-upstream-gen-count': '1',
        'x-acp-upstream-snapshot': JSON.stringify(detachedSnap),
      },
    });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-up-1', prompt: [{ type: 'text', text: '切入继续' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-1', 'x-acp-projection-synced': '1', 'x-acp-upstream-pending': '1' } });
    const snap3 = {
      ...snap1,
      genIdx: 2,
      total_payload_bytes: 1100000 + optB64Bytes,
      json_payload_bytes: 1100000 + optB64Bytes,
      tool_result_bytes: 1050000,
    };
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-session-id': 'agy-up-1',
        'x-acp-transport': 'acp-upstream',
        'x-acp-projection-synced': '1',
        'x-acp-upstream-gen-count': '1',
        'x-acp-upstream-snapshot': JSON.stringify(snap3),
      },
    });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 6000, cacheRead: 280000, cacheWrite: 0 } } });

    // 即使轮次 3 的 context_with_system 不再包含原图，knownImageMetrics 仍准确维持原图压缩率
    const expectedPct = (((pngImg.length - optBytes) / pngImg.length) * 100).toFixed(1);
    assert.ok(app.statuses.at(-1)?.includes(`当前 ${asMiB(snap3.total_payload_bytes)}`), `状态栏当前应为 ~1.05MiB: ${app.statuses.at(-1)}`);
    assert.ok(app.statuses.at(-1)?.includes(`图片压缩率 ${expectedPct}%`), `跨轮重传已归档优化图仍应维持准确压缩率 ${expectedPct}%，实际: ${app.statuses.at(-1)}`);

    // 轮次 4：acp-upstream-unavailable 应平滑回退至本地 acp-stdio 记账
    await app.emit('context_with_system', { messages: [{ role: 'user', content: '无快照回退' }] });
    app.emit('before_provider_request', { payload: { sessionId: 'agy-up-2', prompt: [{ type: 'text', text: '无快照回退' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-2', 'x-acp-upstream-pending': '1' } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-up-2', 'x-acp-transport': 'acp-upstream-unavailable' } });
    await app.emit('message_end', { message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', stopReason: 'stop', usage: { input: 100, cacheRead: 0, cacheWrite: 0 } } });
    await app.emit('agent_settled');

    const summary = JSON.parse(await readFile(join(report, 'summary.json'), 'utf8'));
    assert.equal(summary.request_count, 4, '应精准记录 1 次首轮 + 1 次 detached 499 + 1 次切入全量 + 1 次回退 acp-stdio（不含 reused 与 cutin 占位）');
    assert.deepEqual(summary.requests.map((r) => r.transport), ['acp-upstream', 'acp-upstream', 'acp-upstream', 'acp-stdio']);
    assert.deepEqual(summary.requests.map((r) => r.response_status), [200, 499, 200, 200]);
    assert.deepEqual(summary.requests.map((r) => r.context_tokens), [45000, null, 286000, 100]);
    assert.equal(summary.unique_images, 1);
    assert.equal(summary.image_occurrences, 2);
    assert.equal(summary.repeated_occurrences, 1);
    assert.equal(summary.acp_local_payload_bytes, summary.requests[3].total_payload_bytes);
    assert.equal(summary.observed_upload_bytes, snap1.total_payload_bytes + detachedSnap.total_payload_bytes + snap3.total_payload_bytes);
    assert.match(app.statuses.at(-1), /当前 ACP 本地 .* | ACP 本地累计/);
    await app.emit('session_shutdown');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('英文命令补全、二级模型补全、TUI 通知与跨事件状态栏刷新', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-cmd-tui-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = join(dir, 'config.json');
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  try {
    const modelA = { baseUrl: 'https://example.test/v1', provider: 'openai', id: 'gpt-5', api: 'openai-responses' };
    const modelB = { baseUrl: 'https://example.test/v1', provider: 'custom.cmd', id: 'deepseek/deepseek-v4', api: 'openai-completions' };
    const app = await harness({
      model: modelA,
      modelRegistry: { getAvailable: () => [modelA, modelB], getAll: () => [modelA, modelB] },
    });
    // 所有一级补全均为英文子命令，不包含中文子命令
    const top = app.command.getArgumentCompletions('');
    assert.ok(top.length >= 10);
    for (const item of top) assert.match(item.value, /^[a-z-]+$/);
    assert.equal(app.command.getArgumentCompletions('开'), null);
    assert.equal(app.command.getArgumentCompletions('关'), null);
    assert.equal(app.command.getArgumentCompletions('统计'), null);

    await app.emit('session_start');
    assert.ok(app.statuses.length >= 1, 'session_start 应立即刷新状态栏');
    assert.match(app.statuses.at(-1), /^累计上传 0\.000 MiB \| 当前 0\.000 MiB \| 图片压缩率 0\.0%$/);

    // 二级与三级补全保留完整参数前缀
    const modelSub = app.command.getArgumentCompletions('model o');
    assert.deepEqual(modelSub.map(i => i.value), ['model on', 'model off']);
    const modelTargets = app.command.getArgumentCompletions('model off deepseek');
    assert.deepEqual(modelTargets.map(i => i.value), ['model off custom.cmd/deepseek/deepseek-v4']);

    // /traffic-opt status 必须产出 TUI 通知并刷新状态栏
    const beforeNotices = app.notices.length;
    await app.command.handler('status', app.ctx);
    assert.equal(app.notices.length, beforeNotices + 1);
    assert.match(app.notices.at(-1)[0], /全局优化：开启/);
    assert.match(app.notices.at(-1)[0], /openai\/gpt-5/);

    // 旧中文命令返回英文用法警告
    await app.command.handler('开', app.ctx);
    assert.equal(app.notices.at(-1)[1], 'warning');
    assert.match(app.notices.at(-1)[0], /\/traffic-opt \[on \| off/);

    // after_provider_response 在 resetTransientState 后（无 lastDirectMeta）仍能借 activeCtx 更新状态栏
    await app.emit('session_compact', { reason: 'manual' });
    const countBefore = app.statuses.length;
    const snap = {
      total_payload_bytes: 20480, json_payload_bytes: 20480,
      system_bytes: 2048, user_text_bytes: 18432, assistant_text_bytes: 0,
      tool_call_bytes: 0, tool_result_bytes: 0, image_payload_bytes: 0, image_decoded_bytes: 0,
      tool_schema_bytes: 0, opaque_reasoning_bytes: 0, other_bytes: 0,
      text_content_utf8_bytes: 20000, image_count: 0, images: [], results: [],
    };
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-transport': 'acp-upstream',
        'x-acp-upstream-gen-count': '1',
        'x-acp-upstream-snapshot': JSON.stringify(snap),
      },
    });
    assert.ok(app.statuses.length > countBefore, '无 lastDirectMeta 时仍应通过 activeCtx 更新状态栏');
    assert.ok(app.statuses.at(-1).includes(`当前 ${asMiB(20480)}`));
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('模型级启用：默认全开、单模型关闭仅统计流量隐藏压缩率、切换模型即时同步（含斜杠模型 ID 与 ACP）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-model-toggle-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const configPath = join(dir, 'config.json');
  const reportDir = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = configPath;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = reportDir;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  await writeFile(configPath, JSON.stringify({ enabled: true, skipBelowKB: 0, cache: { enabled: false }, logging: 'off' }));
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const modelHttpA = { baseUrl: 'https://example.test/v1', provider: 'custom.cmd', id: 'deepseek/deepseek-v4', api: 'openai-responses' };
    const modelHttpB = { baseUrl: 'https://example.test/v1', provider: 'openai', id: 'gpt-5', api: 'openai-responses' };
    const modelAcp = { baseUrl: 'acp://antigravity-cli', provider: 'antigravity', id: 'gemini-4-neon', api: 'antigravity-acp' };
    const app = await harness({
      model: modelHttpA,
      modelRegistry: { getAvailable: () => [modelHttpA, modelHttpB, modelAcp], getAll: () => [modelHttpA, modelHttpB, modelAcp] },
    });
    await app.emit('session_start');
    // 默认全部模型启用：显示图片压缩率、暴露 context_recall
    assert.equal(app.tools.get('context_recall').exposure, 'direct');
    assert.match(app.statuses.at(-1), /图片压缩率 0\.0%$/);

    // 准备一张可压缩 PNG
    const raw = Buffer.alloc(360 * 360 * 3);
    let seed = 42;
    for (let i = 0; i < raw.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; raw[i] = seed & 255; }
    const pngB64 = (await sharp(raw, { raw: { width: 360, height: 360, channels: 3 } }).png().toBuffer()).toString('base64');
    const messages = [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', mimeType: 'image/png', data: pngB64 }] }];

    // 模型 A 启用时发一次请求，产生真实图片压缩率
    const optOut = await app.emit('context_with_system', { messages });
    assert.equal(optOut.messages[0].content[1].mimeType, 'image/webp');
    const payloadA = payloadFor(optOut.messages);
    const bodyA = JSON.stringify(payloadA);
    app.emit('before_provider_request', { payload: payloadA });
    await globalThis.fetch(endpoint, { method: 'POST', body: bodyA });
    await app.emit('message_end', { message: { role: 'assistant', usage: { input: 10, cacheRead: 0, cacheWrite: 0 } } });
    const rateA = app.statuses.at(-1).match(/图片压缩率 ([\d.]+%)/)?.[1];
    assert.ok(rateA && rateA !== '0.0%', `启用模型应计算非零压缩率，实际: ${app.statuses.at(-1)}`);

    // 关闭当前模型（含斜杠的模型 ID）
    await app.command.handler('model off', app.ctx);
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.models['custom.cmd/deepseek/deepseek-v4'], false);
    assert.equal(app.tools.get('context_recall').exposure, 'hidden', '关闭当前模型后应隐藏 context_recall');
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false, '关闭当前模型后状态栏不应显示图片压缩率');
    assert.match(app.statuses.at(-1), /^累计上传 [\d.]+ MiB \| 当前 [\d.]+ MiB$/);

    // 在已关闭的模型 A 上发带原图的请求：不压缩、不投影，但继续精确统计上传流量且不稀释图片压缩率
    const passthrough = await app.emit('context_with_system', { messages });
    assert.equal(passthrough, undefined, '关闭模型时 context_with_system 不应修改消息');
    const rawPayload = payloadFor(messages);
    const rawBody = JSON.stringify(rawPayload);
    app.emit('before_provider_request', { payload: rawPayload });
    await globalThis.fetch(endpoint, { method: 'POST', body: rawBody });
    await app.emit('message_end', { message: { role: 'assistant', usage: { input: 20, cacheRead: 0, cacheWrite: 0 } } });
    assert.equal(app.statuses.at(-1), `累计上传 ${asMiB(Buffer.byteLength(bodyA) + Buffer.byteLength(rawBody))} | 当前 ${asMiB(Buffer.byteLength(rawBody))}`);

    // 切换到默认启用的模型 B：状态栏立刻恢复显示压缩率且压缩率未被模型 A 原图稀释
    app.setModel(modelHttpB);
    await app.emit('model_select', { model: modelHttpB, previousModel: modelHttpA, source: 'set' });
    assert.equal(app.tools.get('context_recall').exposure, 'direct');
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${rateA}`), `切回启用模型应维持真实压缩率 ${rateA}，实际: ${app.statuses.at(-1)}`);

    // 关闭 ACP 模型并切换过去：acp-upstream 仍统计流量、状态栏不显示压缩率
    await app.command.handler('models disable antigravity/gemini-4-neon', app.ctx);
    app.setModel(modelAcp);
    await app.emit('model_select', { model: modelAcp, previousModel: modelHttpB, source: 'set' });
    assert.equal(app.tools.get('context_recall').exposure, 'hidden');
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);
    assert.equal(await app.emit('context_with_system', { messages }), undefined);
    app.emit('before_provider_request', { payload: { sessionId: 'agy-dis-1', prompt: [{ type: 'text', text: '看图' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'agy-dis-1', 'x-acp-upstream-pending': '1' } });
    const acpSnap = {
      total_payload_bytes: 50000, json_payload_bytes: 50000,
      system_bytes: 1000, user_text_bytes: 49000, assistant_text_bytes: 0,
      tool_call_bytes: 0, tool_result_bytes: 0, image_payload_bytes: 0, image_decoded_bytes: 0,
      tool_schema_bytes: 0, opaque_reasoning_bytes: 0, other_bytes: 0,
      text_content_utf8_bytes: 49000, image_count: 0, images: [], results: [],
    };
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-session-id': 'agy-dis-1',
        'x-acp-transport': 'acp-upstream',
        'x-acp-upstream-gen-count': '1',
        'x-acp-upstream-snapshot': JSON.stringify(acpSnap),
      },
    });
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);
    assert.ok(app.statuses.at(-1).includes(`当前 ${asMiB(50000)}`));

    // 重新启用 ACP 模型并检查持久化配置清除禁用项
    await app.command.handler('model on', app.ctx);
    assert.equal(app.tools.get('context_recall').exposure, 'direct');
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${rateA}`));
    const afterReenable = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal('antigravity/gemini-4-neon' in afterReenable.models, false);
    assert.equal(afterReenable.models['custom.cmd/deepseek/deepseek-v4'], false);

    await app.emit('agent_settled');
    const summary = JSON.parse(await readFile(join(reportDir, 'summary.json'), 'utf8'));
    assert.equal(summary.request_count, 3, '启用与禁用模型的流量均应计入报告');
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('模型级启用：交互式 TUI 选择器、models list/reset 命令与配置 models 归一化', async () => {
  // 单元测试 configuration.mjs 归一化与模型匹配逻辑
  const normalized = normalizeConfiguration({
    enabled: true,
    models: {
      ' openai/gpt-5 ': false,
      'antigravity/gemini-4-neon': true,
      '': false,
      'invalid/type': 'yes',
    },
  });
  assert.deepEqual(normalized.models, { 'openai/gpt-5': false, 'antigravity/gemini-4-neon': true });
  assert.equal(modelKey({ provider: 'custom.a', id: 'deepseek/v4' }), 'custom.a/deepseek/v4');
  assert.equal(isModelAllowed(normalized, { provider: 'openai', id: 'gpt-5' }), false);
  assert.equal(isModelAllowed(normalized, { provider: 'openai', id: 'gpt-5-mini' }), true);
  assert.equal(isModelEnabled({ ...normalized, enabled: false }, { provider: 'openai', id: 'gpt-5-mini' }), false);
  assert.equal(isModelEnabled({ ...normalized, enabled: false }, { provider: 'antigravity', id: 'gemini-4-neon' }), true, '全局默认关闭时显式设为 true 的模型应立即启用');

  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-select-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const configPath = join(dir, 'config.json');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = configPath;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  try {
    const m1 = { baseUrl: 'https://a.test/v1', provider: 'prov-a', id: 'shared-model', api: 'openai-responses' };
    const m2 = { baseUrl: 'https://b.test/v1', provider: 'prov-b', id: 'shared-model', api: 'openai-responses' };
    const selectCalls = [];
    // 模拟用户在 /traffic-opt models 交互选择器中关闭 m1，然后按 Esc 退出
    let pickStep = 0;
    const app = await harness({
      mode: 'tui',
      model: m1,
      modelRegistry: { getAvailable: () => [m1, m2], getAll: () => [m1, m2] },
      select: async (title, options) => {
        selectCalls.push({ title, options });
        if (pickStep === 0) {
          pickStep++;
          return options.find((opt) => opt.includes('prov-a/shared-model'));
        }
        return undefined;
      },
    });
    await app.emit('session_start');
    await app.command.handler('models', app.ctx);
    assert.equal(selectCalls.length, 2, '切换一个模型后应停留在选择器中，直到取消退出');
    assert.ok(selectCalls[0].options.some((opt) => opt === '[已启用] prov-a/shared-model (当前)'));
    assert.ok(selectCalls[1].options.some((opt) => opt === '[已关闭] prov-a/shared-model (当前)'));
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);

    // 同名裸模型 ID 歧义保护
    await app.command.handler('models disable shared-model', app.ctx);
    assert.equal(app.notices.at(-1)[1], 'warning');
    assert.match(app.notices.at(-1)[0], /多个同名模型/);

    // models list & models reset all
    await app.command.handler('models list', app.ctx);
    assert.match(app.notices.at(-1)[0], /prov-a\/shared-model/);
    await app.command.handler('models reset all', app.ctx);
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).models, {});
    assert.match(app.statuses.at(-1), /图片压缩率 0\.0%$/);
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('虚拟模型路由（pi-virtual）：HTTP、Google 与 antigravity-acp 流量统计、物理模型归属校准与关闭态统计', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-virtual-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const configPath = join(dir, 'config.json');
  const reportDir = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = configPath;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = reportDir;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const virtualModel = { provider: 'router', id: 'fusion', api: 'pi-virtual', baseUrl: '' };
    const sharedBase = 'https://gateway.test/v1';
    const chatModelA = { provider: 'custom.alpha', id: 'shared-chat', api: 'openai-completions', baseUrl: sharedBase };
    const chatModelB = { provider: 'custom.beta', id: 'shared-chat', api: 'openai-completions', baseUrl: sharedBase };
    const geminiPro = { provider: 'custom.gemini', id: 'gemini-2.5-pro', api: 'google-generative-ai', baseUrl: sharedBase };
    const geminiFlash = { provider: 'custom.gemini', id: 'gemini-2.5-flash', api: 'google-generative-ai', baseUrl: sharedBase };
    const acpModel = { provider: 'antigravity', id: 'gemini-4-neon', api: 'antigravity-acp', baseUrl: 'acp://antigravity-cli' };
    const allModels = [virtualModel, chatModelA, chatModelB, geminiFlash, geminiPro, acpModel];
    const app = await harness({
      model: virtualModel,
      modelRegistry: { getAvailable: () => allModels, getAll: () => allModels },
    });
    await app.emit('session_start');
    assert.equal(app.statuses.at(-1), '累计上传 0.000 MiB | 当前 0.000 MiB | 图片压缩率 0.0%');

    // 1) 虚拟模型路由到同网关同名 OpenAI 兼容模型，message_end 精确校准到真实 provider（custom.beta）
    const chatPayload = { model: 'shared-chat', messages: [{ role: 'user', content: '路由到 chat 模型' }] };
    const chatBody = JSON.stringify(chatPayload);
    await app.emit('context_with_system', { messages: [{ role: 'user', content: [{ type: 'text', text: '路由到 chat 模型' }] }] });
    app.emit('before_provider_request', { payload: chatPayload });
    await globalThis.fetch(`${sharedBase}/chat/completions`, { method: 'POST', body: chatBody });
    await app.emit('message_end', {
      message: {
        role: 'assistant', provider: 'custom.beta', model: 'shared-chat', api: 'openai-completions',
        usage: { input: 120, cacheRead: 0, cacheWrite: 0 },
      },
    });
    assert.equal(app.statuses.at(-1), `累计上传 ${asMiB(Buffer.byteLength(chatBody))} | 当前 ${asMiB(Buffer.byteLength(chatBody))} | 图片压缩率 0.0%`);

    // 2) 虚拟模型路由到 Google 模型（payload 无 model 字段，由 URL 精确归属 gemini-2.5-pro）
    const googlePayload = { contents: [{ role: 'user', parts: [{ text: '路由到 gemini' }] }] };
    const googleBody = JSON.stringify(googlePayload);
    await app.emit('context_with_system', { messages: [{ role: 'user', content: [{ type: 'text', text: '路由到 gemini' }] }] });
    app.emit('before_provider_request', { payload: googlePayload });
    await globalThis.fetch(`${sharedBase}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, { method: 'POST', body: googleBody });
    await app.emit('message_end', {
      message: {
        role: 'assistant', provider: 'custom.gemini', model: 'gemini-2.5-pro', api: 'google-generative-ai',
        usage: { input: 240, cacheRead: 0, cacheWrite: 0 },
      },
    });

    // 3) 虚拟模型在全局关闭状态下路由到 antigravity-acp（acp-upstream + MCP 续传）
    await app.command.handler('off', app.ctx);
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);
    await app.emit('context_with_system', { messages: [{ role: 'user', content: [{ type: 'text', text: '路由到 ACP' }] }] });
    app.emit('before_provider_request', { payload: { sessionId: 'virtual-acp-1', prompt: [{ type: 'text', text: '路由到 ACP' }] } });
    app.emit('after_provider_response', { status: 200, headers: { 'x-acp-session-id': 'virtual-acp-1', 'x-acp-upstream-pending': '1' } });
    const acpSnap = {
      total_payload_bytes: 32768, json_payload_bytes: 32768,
      system_bytes: 2048, user_text_bytes: 30720, assistant_text_bytes: 0,
      tool_call_bytes: 0, tool_result_bytes: 0, image_payload_bytes: 0, image_decoded_bytes: 0,
      tool_schema_bytes: 0, opaque_reasoning_bytes: 0, other_bytes: 0,
      text_content_utf8_bytes: 30720, image_count: 0, images: [], results: [],
    };
    app.emit('after_provider_response', {
      status: 200,
      headers: {
        'x-acp-session-id': 'virtual-acp-1',
        'x-acp-transport': 'acp-upstream',
        'x-acp-upstream-gen-count': '1',
        'x-acp-upstream-snapshot': JSON.stringify(acpSnap),
      },
    });
    await app.emit('message_end', {
      message: {
        role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', api: 'antigravity-acp',
        usage: { input: 512, cacheRead: 0, cacheWrite: 0 },
      },
    });
    const totalExpected = Buffer.byteLength(chatBody) + Buffer.byteLength(googleBody) + 32768;
    assert.equal(app.statuses.at(-1), `累计上传 ${asMiB(totalExpected)} | 当前 ${asMiB(32768)}`);

    await app.emit('agent_settled');
    const summary = JSON.parse(await readFile(join(reportDir, 'summary.json'), 'utf8'));
    assert.equal(summary.request_count, 3);
    assert.equal(summary.total_upload_bytes, totalExpected);
    assert.deepEqual(
      summary.requests.map((r) => `${r.provider}/${r.model}:${r.api}:${r.transport}`),
      [
        'custom.beta/shared-chat:openai-completions:http-fetch',
        'custom.gemini/gemini-2.5-pro:google-generative-ai:http-fetch',
        'antigravity/gemini-4-neon:antigravity-acp:acp-upstream',
      ],
    );
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('WebSocket 传输（openai-codex-responses）：全量帧、增量续传帧、错误状态与状态栏/报告联动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-ws-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const priorWS = globalThis.WebSocket;
  const configPath = join(dir, 'config.json');
  const reportDir = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = configPath;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = reportDir;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  class MockCodexWS {
    static OPEN = 1;
    constructor(url) { this.url = String(url); this.frames = []; }
    send(data) { this.frames.push(data); }
  }
  globalThis.WebSocket = MockCodexWS;
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const codexModel = { provider: 'openai-codex', id: 'gpt-5.4', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' };
    const app = await harness({ model: codexModel });
    await app.emit('session_start');

    const socket = new globalThis.WebSocket('wss://chatgpt.com/backend-api/codex/responses');
    // 第 1 轮：完整上下文帧
    const fullPayload = {
      model: 'gpt-5.4',
      instructions: '系统指令',
      input: [{ role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] }],
    };
    const frame1 = JSON.stringify({ type: 'response.create', ...fullPayload });
    await app.emit('context_with_system', { messages: [{ role: 'user', content: [{ type: 'text', text: '第一轮问题' }] }] });
    app.emit('before_provider_request', { payload: fullPayload });
    socket.send(frame1);
    await app.emit('message_end', {
      message: { role: 'assistant', stopReason: 'stop', usage: { input: 300, cacheRead: 100, cacheWrite: 0 } },
    });
    assert.equal(app.statuses.at(-1), `累计上传 ${asMiB(Buffer.byteLength(frame1))} | 当前 ${asMiB(Buffer.byteLength(frame1))} | 图片压缩率 0.0%`);

    // 第 2 轮：websocket-cached 增量续传帧 + 错误响应状态提取
    const fullPayload2 = {
      model: 'gpt-5.4',
      instructions: '系统指令',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: '第一轮回答' }] },
        { role: 'user', content: [{ type: 'input_text', text: '第二轮追问' }] },
      ],
    };
    const deltaFrame = JSON.stringify({
      type: 'response.create',
      model: 'gpt-5.4',
      instructions: '系统指令',
      previous_response_id: 'resp_1',
      input: [{ role: 'user', content: [{ type: 'input_text', text: '第二轮追问' }] }],
    });
    await app.emit('context_with_system', { messages: [{ role: 'user', content: [{ type: 'text', text: '第二轮追问' }] }] });
    app.emit('before_provider_request', { payload: fullPayload2 });
    socket.send(deltaFrame);
    await app.emit('message_end', {
      message: { role: 'assistant', stopReason: 'error', errorMessage: 'Codex error 429 rate limit', usage: { input: 0, cacheRead: 0, cacheWrite: 0 } },
    });
    const expectedTotal = Buffer.byteLength(frame1) + Buffer.byteLength(deltaFrame);
    assert.equal(app.statuses.at(-1), `累计上传 ${asMiB(expectedTotal)} | 当前 ${asMiB(Buffer.byteLength(deltaFrame))} | 图片压缩率 0.0%`);

    await app.emit('agent_settled');
    const summary = JSON.parse(await readFile(join(reportDir, 'summary.json'), 'utf8'));
    const reportMd = await readFile(join(reportDir, 'report.md'), 'utf8');
    assert.equal(summary.request_count, 2);
    assert.equal(summary.total_upload_bytes, expectedTotal);
    assert.equal(summary.requests[0].transport, 'websocket');
    assert.equal(summary.requests[0].context_tokens, 400);
    assert.equal(summary.requests[1].transport, 'websocket');
    assert.equal(summary.requests[1].total_payload_bytes, Buffer.byteLength(deltaFrame));
    assert.equal(summary.requests[1].response_status, 429);
    assert.equal(reportMd.includes('WebSocket 覆盖实际发送帧正文'), true);
    assert.equal(reportMd.includes('WebSocket 未计量'), false);
    await app.emit('session_shutdown');
  } finally {
    globalThis.WebSocket = priorWS;
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('全局关闭下单模型启用立即生效并显示图片压缩率、TUI 菜单状态一致及辅助请求不丢失图片指标', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-traffic-global-off-model-on-'));
  const keys = ['PI_TRAFFIC_OPT_CONFIG_PATH', 'PI_TRAFFIC_OPT_CACHE_DIR', 'PI_TRAFFIC_OPT_REPORT_DIR', 'PI_TRAFFIC_OPT_ARCHIVE_DIR'];
  const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const priorFetch = globalThis.fetch;
  const configPath = join(dir, 'config.json');
  const reportDir = join(dir, 'report');
  process.env.PI_TRAFFIC_OPT_CONFIG_PATH = configPath;
  process.env.PI_TRAFFIC_OPT_CACHE_DIR = join(dir, 'cache');
  process.env.PI_TRAFFIC_OPT_REPORT_DIR = reportDir;
  process.env.PI_TRAFFIC_OPT_ARCHIVE_DIR = join(dir, 'archive');
  await writeFile(configPath, JSON.stringify({ enabled: false, skipBelowKB: 0, cache: { enabled: false }, logging: 'off' }));
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const modelA = { baseUrl: 'https://example.test/v1', provider: 'Codex-Api', id: 'gpt-6.2-sol', api: 'openai-responses' };
    const modelB = { baseUrl: 'https://example.test/v1', provider: 'antigravity', id: 'gemini-4-carbon', api: 'openai-responses' };
    const menuSnapshots = [];
    let menuStep = 0;
    const app = await harness({
      mode: 'tui',
      model: modelA,
      modelRegistry: { getAvailable: () => [modelA, modelB], getAll: () => [modelA, modelB] },
      select: async (title, options) => {
        menuSnapshots.push({ title, options });
        if (menuStep === 0) {
          menuStep++;
          // 在全局关闭的主菜单中，当前模型必须诚实显示“已关闭 → 点击启用”，点击后立即启用
          return options.find((opt) => opt.includes('当前模型 (Codex-Api/gpt-6.2-sol)：已关闭 → 点击启用'));
        }
        return undefined;
      },
    });
    await app.emit('session_start');
    // 初始全局关闭：不显示图片压缩率，隐藏 context_recall
    assert.equal(app.statuses.at(-1), '累计上传 0.000 MiB | 当前 0.000 MiB');
    assert.equal(app.tools.get('context_recall').exposure, 'hidden');

    // 打开主菜单点击启用当前模型：即使全局默认仍为 false，当前模型立即生效，状态栏立刻出现图片压缩率
    await app.command.handler('', app.ctx);
    assert.equal(menuSnapshots.length, 1);
    assert.ok(menuSnapshots[0].options.some((opt) => opt.includes('当前模型 (Codex-Api/gpt-6.2-sol)：已关闭 → 点击启用')));
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).enabled, false);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).models['Codex-Api/gpt-6.2-sol'], true);
    assert.equal(app.tools.get('context_recall').exposure, 'direct');
    assert.match(app.statuses.at(-1), /图片压缩率 0\.0%$/);

    // 发送图片前夹杂一次非推理载荷的 before_provider_request，不应冲掉刚生成的图片压缩指标
    const raw = Buffer.alloc(360 * 360 * 3);
    let seed = 77;
    for (let i = 0; i < raw.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; raw[i] = seed & 255; }
    const pngB64 = (await sharp(raw, { raw: { width: 360, height: 360, channels: 3 } }).png().toBuffer()).toString('base64');
    const messages = [{ role: 'user', content: [{ type: 'text', text: '测试图' }, { type: 'image', mimeType: 'image/png', data: pngB64 }] }];
    const transformed = await app.emit('context_with_system', { messages });
    assert.equal(transformed.messages[0].content[1].mimeType, 'image/webp');
    app.emit('before_provider_request', { payload: { unrelatedClassifierPayload: true } });
    const payload = payloadFor(transformed.messages);
    const body = JSON.stringify(payload);
    app.emit('before_provider_request', { payload });
    await globalThis.fetch(endpoint, { method: 'POST', body });
    await app.emit('message_end', { message: { role: 'assistant', usage: { input: 50, cacheRead: 0, cacheWrite: 0 } } });
    const rate = app.statuses.at(-1).match(/图片压缩率 ([\d.]+%)/)?.[1];
    assert.ok(rate && rate !== '0.0%', `单独启用模型发图后应显示真实非零压缩率，实际: ${app.statuses.at(-1)}`);

    // 切换到未单独启用的 modelB：仍跟随全局默认关闭，不显示图片压缩率
    app.setModel(modelB);
    await app.emit('model_select', { model: modelB, previousModel: modelA, source: 'set' });
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);
    assert.equal(app.tools.get('context_recall').exposure, 'hidden');

    // 用大小写不同的模型标识执行命令行启用：自动匹配规范模型键并立即显示压缩率
    await app.command.handler('model on ANTIGRAVITY/GEMINI-4-CARBON', app.ctx);
    assert.ok(app.statuses.at(-1).endsWith(`图片压缩率 ${rate}`));
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).models['antigravity/gemini-4-carbon'], true);

    // 执行全局 off：清除全部单模型显式 true 覆盖，所有模型回到关闭态
    await app.command.handler('off', app.ctx);
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).models, {});
    assert.equal(app.statuses.at(-1).includes('图片压缩率'), false);
    await app.emit('session_shutdown');
  } finally {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

// node tests/aistudio.mjs — Google AI Studio (makersuite) 来源 + 发送前提速模块
import assert from 'node:assert/strict';
import { normalize, matches, requestSettings, routeOf, prepare } from '../core.js';
import { connectionFor } from '../profiles.js';
import { routeText, channelName } from '../insights.js';
import { instrumentEmitter, createRecorder, stagesOf, ownerOf } from '../speed-core.js';

const yaml = { parse: JSON.parse, stringify: JSON.stringify };
const s = normalize({ mode: 'low' });
const d = () => ({ chat_completion_source: 'makersuite', model: 'gemini-4-neon', stream: true, reasoning_effort: 'auto',
    messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'hi' }], reverse_proxy: 'https://proxy.example/v1' });

// 之前这里返回 undefined，面板永远「等待请求」「记录 0」
const cfg = requestSettings(d(), s, yaml);
assert.ok(cfg && cfg.mode === 'low');
assert.ok(matches(d(), s));
assert.equal(requestSettings({ ...d(), model: 'other' }, s, yaml), undefined);

const req = d();
const note = prepare(req, cfg, yaml);
assert.match(note, /Google AI Studio/);
assert.match(note, /转发未确认/);
assert.equal(req.reasoning_effort, 'low');
assert.equal(routeOf(req, cfg, yaml), 'aistudio');
assert.equal(routeText({ route: 'aistudio', effort: 'low' }), 'Google AI Studio LOW · 转发未确认');
assert.equal(channelName({ google: true }), 'Google AI Studio');

// 想法外的情形：参数被改走，要标「未确认」而不是假装成功
assert.equal(routeOf({ ...req, reasoning_effort: 'high' }, cfg, yaml), 'skip');

// 档案：同一个中转地址 + 预设才归入同一组，且不泄露地址
const ctx = { chatCompletionSettings: { chat_completion_source: 'makersuite', preset_settings_openai: 'p', google_model: 'gemini-4-neon', reverse_proxy: 'https://proxy.example/v1?key=SECRET' } };
const profile = connectionFor(ctx);
assert.equal(profile.google, true);
assert.equal(profile.model, 'gemini-4-neon');
assert.doesNotMatch(JSON.stringify(profile), /proxy|SECRET/);

// 提速模块：监听器限时放行 + 来源不明也限时
function Emitter() { this.events = {}; }
Emitter.prototype.on = function (e, l) { (this.events[e] ||= []).push(l); };
Emitter.prototype.removeListener = function (e, l) { const a = this.events[e]; const i = a?.indexOf(l); if (i > -1) a.splice(i, 1); };
Emitter.prototype.emit = async function (e, ...a) { for (const l of (this.events[e] || []).slice()) await l.apply(this, a); };
const em = new Emitter();
const capped = [];
const inst = instrumentEmitter(em, { watch: new Set(['MESSAGE_SENT']), enabled: () => true, capFor: () => 30,
    record: () => {}, onCap: e => capped.push(e) });
let finished = false;
em.events.MESSAGE_SENT = [async () => { await new Promise(r => setTimeout(r, 120)); finished = true; }]; // 先于模块注册 → 来源不明
const t0 = performance.now();
await em.emit('MESSAGE_SENT');
assert.ok(performance.now() - t0 < 100, '被限时放行，没有等满 120ms');
assert.equal(capped.length, 1);
assert.equal(capped[0].owner.unknown, true);
await new Promise(r => setTimeout(r, 150));
assert.ok(finished, '被放行的监听器仍在后台跑完');
inst.restore();
assert.equal(typeof em.events.MESSAGE_SENT[0], 'function');

assert.deepEqual(ownerOf('at x (http://h/scripts/extensions/third-party/Puppy-ThinkLess-main/index.js:1:1)\n at http://h/scripts/extensions/third-party/Foo/i.js:1:1', 'Puppy-ThinkLess-main'), { name: 'Foo', third: true });
const rec = createRecorder(); rec.begin('发送', 0); rec.mark('userShown', 50); rec.mark('fetchSent', 400); rec.end('完成', 900);
assert.deepEqual(stagesOf(rec.runs[0]).map(x => x.ms), [50, 350, 500]);
console.log('PASS: Google AI Studio source, routing, profile isolation, listener cap');

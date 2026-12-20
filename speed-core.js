// 纯逻辑，不碰 DOM，可在 Node 里直接测试。

export const WATCH = [
    'MESSAGE_SENT', 'USER_MESSAGE_RENDERED', 'GENERATION_STARTED',
    'GENERATE_BEFORE_COMBINE_PROMPTS', 'GENERATE_AFTER_COMBINED_PROMPTS', 'GENERATE_AFTER_DATA',
    'CHAT_COMPLETION_SETTINGS_READY', 'CHAT_COMPLETION_PROMPT_READY',
    'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED',
];

// 每个标记「结束于它」的那一段叫什么
export const STAGE_LABEL = {
    userShown: '发送 → 你的消息上屏',
    genStart: '上屏 → 进入生成',
    promptReady: '组装提示词（世界书/分词/扩展）',
    fetchSent: '提示词就绪 → 请求发出',
    headers: '请求发出 → 接口响应头',
    firstToken: '响应头 → 首个流式片段',
    charShown: '首字 → AI 头像/消息出现',
    end: '正文输出到结束',
    failed: '请求失败',
    live: '▶ 进行中（当前阶段，还在等）',
};

const EXT_RE = /\/scripts\/extensions\/(?:(third-party)\/)?([^/:?#]+)\//;

// 从调用栈里找出是哪个扩展注册的监听器。skip 是本扩展自己的目录名。
export function ownerOf(stack, skip = 'Puppy-ThinkLess') {
    for (const line of String(stack || '').split('\n')) {
        const m = line.match(EXT_RE);
        if (!m) continue;
        let name;
        try { name = decodeURIComponent(m[2]); } catch { name = m[2]; }
        if (name === skip) continue;
        return { name, third: !!m[1] };
    }
    return null;
}

const fnLabel = fn => (fn && fn.name) ? fn.name : '匿名监听器';

// 给事件发射器的监听器加计时/限时。hooks:
//   watch: Set<string>   要计时的事件名
//   enabled(): boolean
//   capFor(owner, event): number  毫秒，0 不限时
//   record(entry)        {event, owner, ms, capped, error}
//   onCap(entry)
//   now(), setTimer(fn, ms), clearTimer(id)  可注入，便于测试
export function instrumentEmitter(emitter, hooks) {
    const now = hooks.now || (() => performance.now());
    const setT = hooks.setTimer || ((f, ms) => setTimeout(f, ms));
    const clrT = hooks.clearTimer || (id => clearTimeout(id));
    const perEvent = new Map();          // event -> WeakMap(orig -> wrapper)
    const wrappers = new WeakSet();
    const table = ev => { let t = perEvent.get(ev); if (!t) perEvent.set(ev, t = new WeakMap()); return t; };

    function wrap(event, fn, owner) {
        if (typeof fn !== 'function' || wrappers.has(fn) || hooks.ignore?.(fn)) return fn;
        const t = table(event);
        if (t.has(fn)) return t.get(fn);
        const w = function (...args) {
            if (!hooks.enabled()) return fn.apply(this, args);
            const start = now();
            const label = owner || { name: fnLabel(fn), third: false, unknown: true };
            let out;
            try {
                out = fn.apply(this, args);
            } catch (error) {
                hooks.record({ event, owner: label, ms: now() - start, error: true });
                throw error;
            }
            if (!out || typeof out.then !== 'function') {
                hooks.record({ event, owner: label, ms: now() - start });
                return out;
            }
            const cap = hooks.capFor(label, event) || 0;
            return new Promise((resolve, reject) => {
                let released = false, timer = null, entry = null;
                const finish = (ok, value) => {
                    const ms = now() - start;
                    if (timer != null) clrT(timer);
                    if (released) {
                        // 已被放行：补记真实总耗时，吞掉迟到的结果/错误
                        if (entry) entry.totalMs = ms;
                        if (!ok) console.warn('[Puppy-ThinkLess 提速] 已放行的监听器后来出错：', label.name, value);
                        return;
                    }
                    released = true;
                    hooks.record({ event, owner: label, ms, error: !ok });
                    ok ? resolve(value) : reject(value);
                };
                out.then(v => finish(true, v), e => finish(false, e));
                if (cap > 0) {
                    timer = setT(() => {
                        if (released) return;
                        released = true;
                        entry = { event, owner: label, ms: now() - start, capped: true, capMs: cap };
                        hooks.record(entry);
                        hooks.onCap?.(entry);
                        resolve(undefined);
                    }, cap);
                }
            });
        };
        w.__orig = fn;
        wrappers.add(w);
        t.set(fn, w);
        return w;
    }

    const originals = {};
    const lookup = (event, fn) => (typeof fn === 'function' && perEvent.get(event)?.get(fn)) || fn;

    for (const name of ['on', 'addListener', 'makeFirst', 'makeLast', 'prependListener']) {
        const orig = emitter[name];
        if (typeof orig !== 'function') continue;
        originals[name] = orig;
        emitter[name] = function (event, listener, ...rest) {
            if (hooks.watch.has(event) && typeof listener === 'function') {
                let stack = '';
                try { stack = new Error().stack; } catch { /* ignore */ }
                listener = wrap(event, listener, ownerOf(stack, hooks.self));
            }
            return orig.call(this, event, listener, ...rest);
        };
    }
    for (const name of ['off', 'removeListener']) {
        const orig = emitter[name];
        if (typeof orig !== 'function') continue;
        originals[name] = orig;
        emitter[name] = function (event, listener, ...rest) {
            return orig.call(this, event, lookup(event, listener), ...rest);
        };
    }
    // 先于本扩展注册、或走了别的入口的监听器：在触发前补包一层
    function scan(self, event) {
        const list = self?.events?.[event];
        if (!Array.isArray(list)) return;
        for (let i = 0; i < list.length; i++) {
            const fn = list[i];
            if (typeof fn === 'function' && !wrappers.has(fn)) list[i] = wrap(event, fn, null);
        }
    }
    for (const name of ['emit', 'emitAndWait']) {
        const orig = emitter[name];
        if (typeof orig !== 'function') continue;
        originals[name] = orig;
        emitter[name] = function (event, ...args) {
            if (hooks.watch.has(event)) { try { scan(this, event); } catch { /* ignore */ } }
            return orig.call(this, event, ...args);
        };
    }
    return {
        wrap,
        // 还原方法，并把仍挂在事件上的包装换回原函数
        restore() {
            for (const [k, v] of Object.entries(originals)) emitter[k] = v;
            for (const list of Object.values(emitter.events || {})) {
                if (!Array.isArray(list)) continue;
                for (let i = 0; i < list.length; i++) if (wrappers.has(list[i])) list[i] = list[i].__orig;
            }
        },
    };
}

// 记录每一轮的时间点
export function createRecorder(now = () => performance.now(), wall = () => Date.now()) {
    const runs = [];
    let current = null;
    let seq = 0;
    const api = {
        runs,
        get current() { return current; },
        begin(kind, t0 = now()) {
            if (current) api.end('superseded');
            current = { id: ++seq, kind, at: wall(), t0, marks: { send: t0 }, listeners: [], jankMs: 0, jankMax: 0, ended: false };
            runs.push(current);
            if (runs.length > 30) runs.shift();
            return current;
        },
        mark(key, t = now()) {
            if (current && current.marks[key] == null) current.marks[key] = t;
        },
        listener(entry) {
            if (!current) { api.orphans.push({ ...entry, at: wall() }); if (api.orphans.length > 40) api.orphans.shift(); return; }
            current.listeners.push(entry);
        },
        orphans: [],
        jank(ms) {
            if (!current) return;
            current.jankMs += ms;
            current.jankMax = Math.max(current.jankMax, ms);
        },
        end(reason, t = now()) {
            if (!current) return null;
            const run = current;
            current = null;
            run.ended = true;
            run.reason = reason;
            if (run.marks.end == null) run.marks.end = t;
            return run;
        },
    };
    return api;
}

// 把时间点换成分段耗时（按实际先后排序，缺失的标记自动合并）
export function stagesOf(run) {
    const items = Object.entries(run.marks)
        .filter(([k]) => k !== 'send')
        .sort((a, b) => a[1] - b[1]);
    const out = [];
    let prev = run.marks.send;
    for (const [key, t] of items) {
        if (key === 'failed' && !out.length && t === prev) continue;
        out.push({ key, label: STAGE_LABEL[key] || key, ms: Math.max(0, t - prev) });
        prev = t;
    }
    return out;
}

export function listenerTotals(run) {
    const map = new Map();
    for (const e of run.listeners) {
        const id = e.owner.name + '|' + e.event;
        const cur = map.get(id) || { owner: e.owner, event: e.event, ms: 0, capped: false, n: 0 };
        cur.ms += e.ms;
        cur.totalMs = Math.max(cur.totalMs || 0, e.totalMs || 0);
        cur.capped ||= !!e.capped;
        cur.n++;
        map.set(id, cur);
    }
    return [...map.values()].sort((a, b) => b.ms - a.ms);
}

export const fmt = ms => ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';

const PATH_HINT = [
    [/\/api\/chats\/save/, '保存聊天很慢：聊天文件过大。建议开新聊天/用检查点分段，并减少同时在写的扩展。'],
    [/\/api\/tokenizers\//, '计算 token 很慢：在「AI 响应配置」里把分词器改成「None / 最佳匹配」，或换个轻量选项。'],
    [/\/thumbnail/, '头像缩略图请求很慢：服务端在忙（CPU/磁盘），属于后台卡顿的连带现象。'],
    [/\/api\/vector\//, '向量库请求很慢：检查向量存储扩展的嵌入服务是否可达，或暂时关闭。'],
    [/\/api\/worldinfo\//, '世界书请求很慢：条目过大或过多。'],
    [/\/api\/translate\//, '翻译请求很慢：翻译扩展在拖后腿，可关掉自动翻译。'],
];

// 规则化建议。ctx: { slow: [{path, dur, server}], cappedMs }
export function advise(run, ctx = {}) {
    const tips = [];
    if (!run) return tips;
    const st = stagesOf(run);
    const get = k => st.find(s => s.key === k)?.ms;
    const assemble = (get('promptReady') || 0) + (get('fetchSent') || 0);
    const front = (get('userShown') || 0) + (get('genStart') || 0) + assemble;
    const wait = (get('headers') || 0) + (get('firstToken') || 0);

    const lt = listenerTotals(run).filter(l => l.ms >= 1500);
    for (const l of lt.slice(0, 3)) {
        const who = l.owner.unknown ? `某个监听器（${l.owner.name}）` : `扩展「${l.owner.name}」`;
        tips.push(`${who}在「${l.event}」阻塞了 ${fmt(l.ms)}${l.capped ? '（已限时放行）' : ''}。` +
            (l.capped ? '想彻底解决请在它自己的设置里关掉联网/自动功能。' : '可在下方设置里给第三方扩展限时放行，或在该扩展里关掉自动功能。'));
    }
    if (get('userShown') > 2000) tips.push(`发送后 ${fmt(get('userShown'))} 才看到自己的消息：多半是发送前后有扩展在阻塞，或聊天过长导致页面渲染慢。`);
    if (assemble > 3000) tips.push(`组装提示词并发出请求用了 ${fmt(assemble)}：常见原因是世界书/向量/总结类扩展、分词器计算、聊天历史过长。`);
    if (run.jankMs > 1500) tips.push(`浏览器主线程累计卡顿 ${fmt(run.jankMs)}（最长一次 ${fmt(run.jankMax)}）：打开下方「渲染优化」，并把「加载消息数」调小。`);
    if (wait > 15000 && front < 3000 && run.jankMs < 1500) {
        tips.push(`前端只花了 ${fmt(front)}，等待主要在请求发出之后（${fmt(wait)}）：这是中转排队或模型在先想很久，不是酒馆页面卡。可以换更低思考档位、检查中转是否限流、或先在中转后台看请求是否真的到了。`);
    }
    if (get('headers') > 10000) tips.push(`接口响应头等了 ${fmt(get('headers'))}：连接/排队阶段就慢，优先怀疑中转或网络（代理、跨境线路）。`);
    if (get('charShown') > 3000) tips.push(`首字之后 ${fmt(get('charShown'))} 才出现 AI 消息：浏览器渲染或主题特效拖慢，试试开启「渲染优化」。`);
    for (const s of ctx.slow || []) {
        for (const [re, text] of PATH_HINT) if (re.test(s.path)) { tips.push(`${s.path} 耗时 ${fmt(s.dur)}（服务端处理 ${fmt(s.server)}）。${text}`); break; }
    }
    if (!tips.length) tips.push('这一轮没有发现明显的前端瓶颈。若仍觉得慢，请点「复制诊断报告」把几轮的数据发给我。');
    return [...new Set(tips)];
}

export function report(runs, extra = {}) {
    const lines = [`Puppy ThinkLess 发送前耗时 v${extra.version || ''}`, extra.ua || '', ''];
    for (const run of runs.slice(-5)) {
        const total = (run.marks.end ?? run.marks.send) - run.marks.send;
        lines.push(`#${run.id} ${new Date(run.at).toLocaleTimeString()} ${run.kind} 共 ${fmt(total)}${run.reason ? '（' + run.reason + '）' : ''}`);
        for (const s of stagesOf(run)) lines.push(`  ${s.label}：${fmt(s.ms)}`);
        if (run.jankMs > 200) lines.push(`  主线程卡顿合计 ${fmt(run.jankMs)}，最长 ${fmt(run.jankMax)}`);
        for (const l of listenerTotals(run).filter(x => x.ms >= 300).slice(0, 6)) {
            lines.push(`  监听器 ${l.owner.name} @ ${l.event}：${fmt(l.ms)}${l.capped ? ' [已放行]' : ''}`);
        }
        lines.push('');
    }
    if (extra.slow?.length) {
        lines.push('慢请求：');
        for (const s of extra.slow) lines.push(`  ${s.path}  总 ${fmt(s.dur)}  服务端 ${fmt(s.server)}`);
        lines.push('');
    }
    if (extra.settings) lines.push('设置：' + JSON.stringify(extra.settings));
    return lines.join('\n');
}

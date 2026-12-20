import { WATCH, instrumentEmitter, createRecorder, stagesOf, listenerTotals, advise, report, fmt } from './speed-core.js?v=2.8.8';

// 提速诊断：只放在「更多设置」里的一个折叠项，不新增面板、悬浮层或按钮。
const KEY = 'puppyThinkLessSpeed';
const defaults = { enabled: true, capSec: 3, capBuiltin: true, capUnknown: true, cv: true, lite: true, v: 2 };
const KIND = { normal: '发送', regenerate: '重新生成', swipe: '滑动', continue: '继续', impersonate: '代入' };
const selfName = (() => {
    try { return decodeURIComponent(new URL(import.meta.url).pathname.match(/\/extensions\/(?:third-party\/)?([^/]+)\//)?.[1] || ''); } catch { return ''; }
})() || 'Puppy-ThinkLess';

export function mountSpeed(root, version) {
    const ctx = SillyTavern.getContext();
    const es = ctx.eventSource;
    const et = ctx.eventTypes ?? ctx.event_types ?? {};
    const s = ctx.extensionSettings[KEY] = Object.assign({}, defaults, ctx.extensionSettings[KEY]);
    // 2.8.9：旧版默认 10 秒且不限内置扩展，发送前仍可能卡很久。升级时一次性换成更积极的默认值。
    if ((s.v || 1) < 2) Object.assign(s, { capSec: 3, capBuiltin: true, capUnknown: true, enabled: true, cv: true, lite: true, v: 2 });
    ctx.saveSettingsDebounced?.();
    const save = () => ctx.saveSettingsDebounced?.();
    const now = () => performance.now();
    const toast = (kind, text, opt = {}) => { try { window.toastr?.[kind](text, 'Puppy 提速', { timeOut: 6000, ...opt }); } catch { /* ignore */ } };
    const rec = createRecorder(now);
    const mine = new WeakSet();

    /* ---- 渲染优化：作用在酒馆页面上，不在面板的 shadow 里 ---- */
    const style = document.createElement('style');
    style.id = 'pt-speed-style';
    style.textContent = `
body.pt-cv #chat .mes:nth-last-child(n+9) { content-visibility: auto; contain-intrinsic-size: auto 170px; }
body.pt-lite *, body.pt-lite *::before, body.pt-lite *::after { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
body.pt-lite #chat .mes, body.pt-lite #chat .mes * { animation: none !important; transition: none !important; }
body.pt-lite #bg1, body.pt-lite #bg_custom { filter: none !important; }`;
    document.head.append(style);
    const applyPerf = () => {
        document.body.classList.toggle('pt-cv', !!s.enabled && !!s.cv);
        document.body.classList.toggle('pt-lite', !!s.enabled && !!s.lite);
    };

    /* ---- 慢请求（头像缩略图、保存聊天等） ---- */
    const slowReq = [];
    try {
        new PerformanceObserver(list => {
            for (const e of list.getEntries()) {
                if (!['fetch', 'xmlhttprequest', 'img'].includes(e.initiatorType)) continue;
                let path;
                try { path = new URL(e.name).pathname; } catch { continue; }
                if (/\/generate$/.test(path)) continue;
                const server = e.responseStart && e.requestStart ? e.responseStart - e.requestStart : 0;
                if (e.duration < 3000 && server < 1500) continue;
                slowReq.push({ path, dur: e.duration, server, at: Date.now() });
                if (slowReq.length > 60) slowReq.shift();
            }
        }).observe({ type: 'resource', buffered: true });
    } catch { /* 浏览器不支持就算了 */ }
    function slowRecent() {
        const cut = Date.now() - 10 * 60 * 1000;
        const best = new Map();
        for (const r of slowReq) if (r.at >= cut && (!best.has(r.path) || best.get(r.path).dur < r.dur)) best.set(r.path, r);
        return [...best.values()].sort((a, b) => b.dur - a.dur).slice(0, 5);
    }

    /* ---- 给事件监听器计时/限时 ---- */
    const watch = new Set(WATCH.map(n => et[n]).filter(Boolean));
    instrumentEmitter(es, {
        watch,
        self: selfName,
        enabled: () => s.enabled,
        ignore: fn => mine.has(fn),
        capFor: owner => {
            const cap = (Number(s.capSec) || 0) * 1000;
            if (!cap) return 0;
            if (owner.unknown) return s.capUnknown ? cap : 0;
            if (!owner.third && !s.capBuiltin) return 0;
            return cap;
        },
        record: entry => { if (entry.ms >= 30 || entry.capped) rec.listener(entry); },
        onCap: entry => toast('warning',
            `「${entry.owner.name}」在「${entry.event}」卡了 ${Math.round(entry.capMs / 1000)} 秒，已先放行，它会在后台继续跑。`, { timeOut: 9000 }),
    });

    /* ---- 一轮生成的时间点 ---- */
    let pendingSend = null, quiet = 0, safety = 0, lastTick = now();
    const startRun = kind => {
        let t0 = now();
        if (pendingSend != null && t0 - pendingSend < 60000) t0 = pendingSend;
        pendingSend = null;
        const run = rec.begin(kind, t0);
        clearTimeout(safety);
        safety = setTimeout(() => finishRun('超时放弃'), 20 * 60 * 1000);
        lastTick = now();
        return run;
    };
    const finishRun = reason => {
        clearTimeout(safety);
        const run = rec.end(reason);
        if (!run) return;
        const front = stagesOf(run).filter(x => ['userShown', 'genStart', 'promptReady', 'fetchSent'].includes(x.key));
        const worst = front.sort((a, b) => b.ms - a.ms)[0];
        if (worst && (worst.ms >= 5000 || run.jankMs >= 1500)) {
            toast('info', `发送前最慢环节：${worst.label} ${fmt(worst.ms)}${run.jankMs >= 1500 ? `；页面卡顿共 ${fmt(run.jankMs)}` : ''}。可在「更多设置 → 提速诊断」查看。`);
        }
        show();
    };
    const on = (name, fn) => { if (et[name]) { mine.add(fn); es.on(et[name], fn); } };
    on('MESSAGE_SENT', () => { if (rec.current) finishRun('被新一轮取代'); startRun('发送'); });
    on('GENERATION_STARTED', (type, _o, dry) => {
        if (dry) return;
        if (type === 'quiet') { quiet++; return; }
        if (rec.current && rec.current.marks.genStart != null) finishRun('被新一轮取代');
        if (!rec.current) startRun(KIND[type] || type || '生成');
        rec.mark('genStart');
    });
    on('CHAT_COMPLETION_SETTINGS_READY', () => rec.mark('promptReady'));
    on('GENERATE_AFTER_DATA', () => rec.mark('promptReady'));
    on('STREAM_TOKEN_RECEIVED', () => { if (rec.current) rec.mark('firstToken'); });
    on('MESSAGE_RECEIVED', () => { if (rec.current) rec.mark('firstToken'); });
    on('GENERATION_ENDED', () => { if (quiet > 0) { quiet--; return; } finishRun('完成'); });
    on('GENERATION_STOPPED', () => { quiet = 0; finishRun('手动停止'); });
    on('CHAT_CHANGED', () => { quiet = 0; if (rec.current) finishRun('切换聊天'); });

    document.addEventListener('click', e => { if (e.target?.closest?.('#send_but')) pendingSend = now(); }, true);
    document.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target?.id === 'send_textarea') pendingSend = now();
    }, true);

    const markAfterPaint = key => {
        let done = false;
        const fin = () => { if (!done) { done = true; rec.mark(key, now()); } };
        requestAnimationFrame(() => setTimeout(fin, 0));
        setTimeout(fin, 3000);
    };
    const chatEl = document.getElementById('chat');
    if (chatEl) {
        new MutationObserver(list => {
            if (!rec.current) return;
            for (const m of list) for (const n of m.addedNodes) {
                if (n.nodeType !== 1 || !n.classList?.contains('mes')) continue;
                if (n.getAttribute('is_user') === 'true') markAfterPaint('userShown');
                else if (n.getAttribute('is_system') !== 'true') markAfterPaint('charShown');
            }
        }).observe(chatEl, { childList: true });
    }

    // 请求发出 / 响应头。只观察，不改动返回的 Promise。
    const prevFetch = window.fetch;
    window.fetch = function (input, init) {
        const request = prevFetch.apply(this, arguments);
        try {
            const run = rec.current;
            if (run && run.marks.fetchSent == null && (init?.method || 'GET').toUpperCase() === 'POST') {
                const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
                if (url.origin === location.origin && /\/generate$/.test(url.pathname)) {
                    rec.mark('fetchSent');
                    request.then(() => rec.mark('headers'), () => rec.mark('failed')).catch(() => {});
                }
            }
        } catch { /* 只观察 */ }
        return request;
    };

    // 主线程卡顿：定时器迟到多少，就是页面被占了多久
    setInterval(() => {
        const t = now();
        const late = t - lastTick - 250;
        lastTick = t;
        if (document.hidden || !rec.current) return;
        if (late > 200) rec.jank(late);
    }, 250);
    document.addEventListener('visibilitychange', () => { lastTick = now(); });

    /* ---- 界面：「更多设置」里的折叠项 ---- */
    const el = document.createElement('details');
    el.dataset.speed = '';
    el.innerHTML = `
<summary>提速诊断<span data-speed-state role="status">待发送</span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>
<small>发送后分段计时，指出是页面、某个扩展还是上游在拖慢。</small>
<div data-speed-stages></div>
<label class="switch">开启计时与限时放行<input type="checkbox" role="switch" data-sk="enabled"></label>
<label class="alias">第三方扩展最多卡住几秒（0 不限时）<input type="number" min="0" max="120" inputmode="numeric" data-sk="capSec"></label>
<label class="switch">内置扩展也限时<input type="checkbox" role="switch" data-sk="capBuiltin"></label>
<label class="switch">来源不明的监听器也限时<input type="checkbox" role="switch" data-sk="capUnknown"></label>
<label class="switch">较早的消息跳过渲染<input type="checkbox" role="switch" data-sk="cv"></label>
<label class="switch">关闭毛玻璃模糊与消息动画<input type="checkbox" role="switch" data-sk="lite"></label>
<div class="patch-actions"><button type="button" data-speed-copy>复制发送前耗时</button><button type="button" data-speed-clear>清空</button></div>`;
    root.append(el);
    const $ = sel => el.querySelector(sel);
    const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    function show() {
        const run = rec.runs[rec.runs.length - 1];
        const box = $('[data-speed-stages]');
        if (!run) { $('[data-speed-state]').textContent = '待发送'; box.textContent = ''; return; }
        const end = run.marks.end ?? now();
        const st = stagesOf({ ...run, marks: { ...run.marks, ...(run.ended ? {} : { live: end }) } });
        const lt = listenerTotals(run).filter(x => x.ms >= 300).slice(0, 4);
        const tips = advise(run, { slow: slowRecent() });
        $('[data-speed-state]').textContent = run.ended ? `${run.kind} ${fmt(end - run.marks.send)}` : '进行中';
        box.innerHTML = `<small>${st.map(x => `${esc(x.label)}：<b>${fmt(x.ms)}</b>`).join('<br>')}</small>`
            + (run.jankMs > 200 ? `<small>页面卡顿合计 ${fmt(run.jankMs)}，最长一次 ${fmt(run.jankMax)}</small>` : '')
            + (lt.length ? `<small>${lt.map(l => `${esc(l.owner.name)}（${esc(l.event)}）：<b>${fmt(l.ms)}</b>${l.capped ? ' · 已放行' : ''}`).join('<br>')}</small>` : '')
            + `<small>${tips.map(t => esc(t)).join('<br>')}</small>`;
    }
    const sync = () => {
        for (const input of el.querySelectorAll('[data-sk]')) {
            const k = input.dataset.sk;
            if (input.type === 'checkbox') input.checked = !!s[k]; else input.value = s[k];
        }
    };
    el.addEventListener('change', e => {
        const k = e.target?.dataset?.sk;
        if (!k) return;
        s[k] = e.target.type === 'checkbox' ? e.target.checked : Math.max(0, Math.min(120, Number(e.target.value) || 0));
        save();
        applyPerf();
    });
    el.addEventListener('toggle', () => { if (el.open) show(); });
    $('[data-speed-clear]').onclick = () => { rec.runs.length = 0; slowReq.length = 0; show(); };
    $('[data-speed-copy]').onclick = () => {
        const text = report(rec.runs, { version, ua: navigator.userAgent, slow: slowRecent(), settings: s });
        const done = () => toast('success', '已复制，直接粘贴发给我即可。', { timeOut: 3000 });
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => toast('error', '复制失败，请手动选择。'));
        else toast('error', '当前环境不能复制。');
    };
    sync();
    applyPerf();
    return { show };
}

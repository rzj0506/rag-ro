// ==UserScript==
// @name         Ragna Survivors 刷图助手
// @namespace    https://github.com/rzj0506/rag-ro
// @version      0.1.1
// @description  副本自动走位、自动拾取掉落物和宝箱，支持拖动面板。
// @match        https://ragnasurvivors.online/*
// @match        https://www.ragnasurvivors.online/*
// @run-at       document-idle
// @grant        none
// @sandbox      raw
// @noframes
// @updateURL    https://raw.githubusercontent.com/rzj0506/rag-ro/main/rag-ro.user.js
// @downloadURL  https://raw.githubusercontent.com/rzj0506/rag-ro/main/rag-ro.user.js
// ==/UserScript==

(() => {
    'use strict';

    const panelId = 'rag-ro-assistant';
    const storageKey = `${panelId}:settings`;
    if (document.getElementById(panelId)) return;

    const movementKeys = { w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD' };
    const manualKeys = new Set([...Object.keys(movementKeys), 'arrowup', 'arrowleft', 'arrowdown', 'arrowright']);
    const directions = [
        { x: 1, y: 0, keys: ['d'] }, { x: 1, y: 1, keys: ['s', 'd'] },
        { x: 0, y: 1, keys: ['s'] }, { x: -1, y: 1, keys: ['s', 'a'] },
        { x: -1, y: 0, keys: ['a'] }, { x: -1, y: -1, keys: ['w', 'a'] },
        { x: 0, y: -1, keys: ['w'] }, { x: 1, y: -1, keys: ['w', 'd'] },
    ];
    for (const direction of directions) {
        const length = Math.hypot(direction.x, direction.y);
        direction.x /= length;
        direction.y /= length;
    }
    const stationary = { x: 0, y: 0, keys: [] };
    const heldKeys = new Set();
    const attemptedModules = new Set();
    const saved = loadSettings();
    const settings = { walk: saved.walk !== false, loot: saved.loot !== false, position: saved.position };
    let enabled = false;
    let scene;
    let sceneTime = 0;
    let connected = false;
    let incompatible = false;
    let probeAt = 0;
    let run;
    let planner = newPlanner();
    const panel = mountPanel();

    function loadSettings() {
        try {
            return JSON.parse(localStorage.getItem(storageKey)) ?? {};
        } catch {
            return {};
        }
    }

    function saveSettings() {
        try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Storage may be disabled. */ }
    }

    function newPlanner() {
        return { direction: stationary, patrol: directions[0], turnAt: 0, ignored: new WeakMap(), progress: null };
    }

    function mountPanel() {
        const host = document.createElement('div');
        host.id = panelId;
        Object.assign(host.style, { position: 'fixed', zIndex: '2147483647', top: '12px', left: '12px' });
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { color: #edf1ff; font: 13px/1.4 system-ui, sans-serif; color-scheme: dark; }
                section { width: min(238px, calc(100vw - 16px)); box-sizing: border-box; background: #151926;
                    border: 1px solid #515978; border-radius: 12px; box-shadow: 0 6px 22px #0008; }
                header { display: flex; align-items: center; justify-content: space-between; gap: 6px;
                    padding: 10px 12px; border-bottom: 1px solid #353c54; cursor: grab; user-select: none; touch-action: none; }
                header:active { cursor: grabbing; }
                header span { color: #aeb9d6; font-size: 12px; }
                main { padding: 10px 12px; display: grid; gap: 9px; }
                .options { display: flex; gap: 8px; flex-wrap: wrap; }
                label { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; }
                input { margin: 0; accent-color: #8fdec8; }
                button { width: 100%; padding: 5px 8px; border: 1px solid #8fdec8; border-radius: 6px;
                    background: #aaf0dc; color: #14282e; font: inherit; font-weight: 700; cursor: pointer; }
                button[aria-pressed="true"] { background: #1d343d; color: #bdffec; }
                output { min-height: 1.4em; color: #c4cee7; overflow-wrap: anywhere; }
            </style>
            <section aria-label="Ragna Survivors 刷图助手">
                <header title="按住拖动"><strong>刷图助手</strong><span>F8 启停</span></header>
                <main>
                    <div class="options">
                        <label><input type="checkbox" data-setting="walk">自动走位</label>
                        <label><input type="checkbox" data-setting="loot">自动拾取</label>
                    </div>
                    <button type="button" aria-pressed="false">启动</button>
                    <output aria-live="polite">已停止</output>
                </main>
            </section>`;
        const handle = shadow.querySelector('header');
        const toggle = shadow.querySelector('button');
        const status = shadow.querySelector('output');
        toggle.addEventListener('click', () => setEnabled(!enabled));
        for (const box of shadow.querySelectorAll('[data-setting]')) {
            const key = box.dataset.setting;
            box.checked = settings[key];
            box.addEventListener('change', () => {
                settings[key] = box.checked;
                saveSettings();
                releaseMovement();
                planner = newPlanner();
            });
        }
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            shadow.addEventListener(type, event => event.stopPropagation());
        }
        document.body.append(host);

        const place = (left, top) => {
            const maxLeft = Math.max(0, window.innerWidth - host.offsetWidth);
            const maxTop = Math.max(0, window.innerHeight - host.offsetHeight);
            const position = { left: Math.max(0, Math.min(maxLeft, left)), top: Math.max(0, Math.min(maxTop, top)) };
            host.style.left = `${position.left}px`;
            host.style.top = `${position.top}px`;
            return position;
        };
        const startPosition = settings.position;
        if (Number.isFinite(startPosition?.left) && Number.isFinite(startPosition?.top)) {
            place(startPosition.left, startPosition.top);
        } else {
            place(window.innerWidth - host.offsetWidth - 16, Math.min(250, window.innerHeight / 3));
        }
        let drag;
        handle.addEventListener('pointerdown', event => {
            if (!event.isPrimary || event.button !== 0) return;
            const rect = host.getBoundingClientRect();
            drag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
            handle.setPointerCapture(drag.id);
        });
        handle.addEventListener('pointermove', event => {
            if (drag?.id !== event.pointerId) return;
            settings.position = place(event.clientX - drag.x, event.clientY - drag.y);
        });
        handle.addEventListener('lostpointercapture', () => {
            drag = null;
            saveSettings();
        });
        window.addEventListener('resize', () => {
            const { left, top } = host.getBoundingClientRect();
            place(left, top);
        });
        return { toggle, status };
    }

    function setStatus(message) {
        if (panel.status.textContent !== message) panel.status.textContent = message;
    }

    function setEnabled(active, message = '已停止') {
        enabled = active;
        releaseMovement();
        planner = newPlanner();
        panel.toggle.setAttribute('aria-pressed', String(active));
        panel.toggle.textContent = active ? '停止' : '启动';
        if (active) safelyTick();
        else setStatus(message);
    }

    function sendKey(type, key) {
        window.dispatchEvent(new KeyboardEvent(type, { key, code: movementKeys[key], bubbles: true, cancelable: true }));
    }

    function setMovement(keys) {
        for (const key of heldKeys) {
            if (keys.includes(key)) continue;
            heldKeys.delete(key);
            sendKey('keyup', key);
        }
        for (const key of keys) {
            if (heldKeys.has(key)) continue;
            heldKeys.add(key);
            sendKey('keydown', key);
        }
    }

    function releaseMovement() {
        setMovement([]);
    }

    function editing(event) {
        const element = event.composedPath()[0];
        return element instanceof Element && element.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
    }

    window.addEventListener('keydown', event => {
        if (!event.isTrusted || editing(event)) return;
        if (event.code === 'F8' && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey) {
            event.preventDefault();
            setEnabled(!enabled);
        } else if (enabled && manualKeys.has(event.key.toLowerCase())) {
            setEnabled(false, '已手动接管');
        }
    }, true);
    window.addEventListener('pointerdown', event => {
        if (event.isTrusted && enabled && event.target instanceof Element && event.target.matches('#game canvas')) {
            setEnabled(false, '已手动接管');
        }
    }, true);
    window.addEventListener('blur', releaseMovement);
    window.addEventListener('pagehide', releaseMovement);
    document.addEventListener('visibilitychange', releaseMovement);

    function atlasModuleUrl() {
        const links = Array.from(document.querySelectorAll('link[rel="modulepreload"]'), link => link.href);
        const resources = performance.getEntriesByType('resource').map(entry => entry.name);
        return [...links, ...resources].find(address => {
            const url = new URL(address, location.href);
            return url.origin === location.origin && /^\/assets\/atlas-[\w-]+\.js$/.test(url.pathname);
        });
    }

    async function connect() {
        // Wait for the actual game to initialize before importing its already-loaded module.
        if (!document.querySelector('#game canvas')) return;
        const address = atlasModuleUrl();
        if (!address || attemptedModules.has(address)) return;
        attemptedModules.add(address);
        try {
            const module = await import(address);
            // Vite changes export aliases between builds. The expedition methods retain their names.
            const expedition = Object.values(module).find(exported => {
                const prototype = exported?.prototype;
                return prototype && ['update', 'updatePlayer', 'updatePickups', 'updateTeles']
                    .every(name => typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === 'function');
            });
            if (!expedition) {
                incompatible = true;
                return;
            }
            const update = expedition.prototype.update;
            expedition.prototype.update = function (...args) {
                const result = Reflect.apply(update, this, args);
                scene = this;
                sceneTime = performance.now();
                return result;
            };
            connected = true;
        } catch {
            incompatible = true;
        }
    }

    function shown(element) {
        return !!element && !element.classList.contains('hidden') && element.getClientRects().length > 0;
    }

    function screenBlocked() {
        const active = document.activeElement;
        if (active?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
        return [...document.querySelectorAll('.screen:not(.hidden), [role="dialog"][aria-modal="true"]')].some(shown);
    }

    function point(value) {
        return Number.isFinite(value?.x) && Number.isFinite(value?.y);
    }

    function distance(a, b) {
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function hazardList(field, enemies) {
        const hazards = field.teles.filter(telegraph => !telegraph.g?.destroyed).map(telegraph => telegraph.sp);
        for (const enemy of enemies) {
            const brain = enemy.brain;
            for (const area of brain?.hz ?? []) {
                if (area.g?.destroyed) continue;
                const shape = area.kind === 'quake' ? 'band' : area.kind === 'cone' ? 'cone' : 'ring';
                hazards.push({ ...area, s: shape });
            }
            const cast = brain?.phase;
            if (!cast || cast.ring?.destroyed) continue;
            if (['aim', 'jump', 'burrow'].includes(cast.k)) {
                hazards.push({ s: 'ring', x: cast.tx, y: cast.ty, r: brain.leapR });
            } else if (cast.k === 'line' || cast.k === 'charge' || (cast.k === 'pull' && cast.mode === 'hook')) {
                const length = cast.k === 'charge' ? Math.hypot(cast.ox + cast.vx * cast.len - enemy.x, cast.oy + cast.vy * cast.len - enemy.y) : cast.len;
                hazards.push({ s: 'line', x: enemy.x, y: enemy.y, vx: cast.vx, vy: cast.vy, len: length, w: 30 });
            } else if (cast.k === 'pull' && cast.mode === 'wind') {
                hazards.push({ s: 'ring', x: enemy.x, y: enemy.y, r: 330 });
            }
        }
        return hazards.filter(shape => point(shape) && (
            shape.s === 'line' ? [shape.vx, shape.vy, shape.len].every(Number.isFinite) : Number.isFinite(shape.r)
        ));
    }

    function hazardClearance(position, shape) {
        const dx = position.x - shape.x;
        const dy = position.y - shape.y;
        if (shape.s === 'line') {
            const along = dx * shape.vx + dy * shape.vy;
            const across = Math.abs(dy * shape.vx - dx * shape.vy);
            return Math.max(-along, along - shape.len, across - (shape.w ?? 22));
        }
        const radius = Math.hypot(dx, dy);
        if (shape.s === 'band') return Math.max((shape.r0 ?? 0) - radius, radius - shape.r);
        if (shape.s === 'cone') {
            const angle = Math.atan2(dy, dx) - (shape.a ?? 0);
            const deviation = Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle)));
            return Math.max(radius - shape.r, (deviation - (shape.spread ?? .8)) * radius);
        }
        return radius - shape.r;
    }

    function riskAt(position, enemies, hazards) {
        let warning = 0;
        let contact = 0;
        let crowd = 0;
        for (const hazard of hazards) warning = Math.max(warning, 13 - hazardClearance(position, hazard));
        for (const enemy of enemies) {
            const space = (enemy.radius ?? 12) + (enemy.kind === 'mob' ? 26 : 43);
            const separation = distance(position, enemy);
            contact = Math.max(contact, space - separation);
            crowd += Math.max(0, space + 45 - separation);
        }
        return { warning, contact, crowd };
    }

    function canAffordChest(field) {
        const cost = typeof field.chestCost === 'function' ? field.chestCost() : field.chestCost;
        const price = Number.isFinite(cost) ? cost
            : Number(document.getElementById('chest-cost')?.textContent.match(/\d+/)?.[0]);
        return !Number.isFinite(price) || !Number.isFinite(field.zeny) || field.zeny >= price;
    }

    function pickTarget(field, position, now) {
        const magnet = Math.max(18, 90 * (field.pickupMul || 1));
        let affordable;
        let best = null;

        function consider(drop, isChest) {
            if (!point(drop) || drop.dead || (planner.ignored.get(drop) ?? 0) > now) return;
            if (isChest && (drop.opened || !(affordable ??= canAffordChest(field)))) return;
            if (!isChest && (drop.petPull || best?.isChest)) return;
            const separation = distance(position, drop);
            if (!isChest && (separation > 650 || (drop.pulled && separation < magnet))) return;
            const screen = field.map.project(drop.x, drop.y, 0);
            if (!(screen.x >= 0 && screen.x <= innerWidth && screen.y >= 0 && screen.y <= innerHeight)) return;
            const rank = separation - (isChest ? 0 : drop.kind === 'item' ? 160 : drop.kind === 'xp' ? 35 : 0);
            if (best?.isChest === isChest && rank >= best.rank) return;
            best = { drop, separation, isChest, rank };
        }

        for (const drop of field.pickups) consider(drop, drop?.kind === 'chest');
        if (Array.isArray(field.chests)) {
            for (const chest of field.chests) consider(chest, true);
        }
        return best;
    }

    function candidatePath(field, position, direction, lookahead) {
        const samples = [];
        for (let step = 8; step <= lookahead; step += 8) {
            const x = position.x + direction.x * step;
            const y = position.y + direction.y * step;
            if (!field.map.walkable(x, y) || field.ninho?.blocked(x, y)) break;
            samples.push({ x, y });
        }
        return samples;
    }

    function chooseDirection(field, position, target, enemies, hazards, now) {
        const currentRisk = riskAt(position, enemies, hazards);
        const urgent = currentRisk.warning > 0 || currentRisk.contact > 0;
        if (!settings.walk && (urgent || !target)) return { direction: stationary, urgent };
        if (now >= planner.turnAt) {
            const index = directions.indexOf(planner.direction);
            planner.patrol = directions[(index + directions.length + (index < 0 ? 1 : 2)) % directions.length];
            planner.turnAt = now + 1900;
        }

        const speed = field.baseSpeed * field.moveMul;
        const lookahead = Number.isFinite(speed) ? Math.max(32, Math.min(72, speed * .32)) : 48;
        const targetDistance = target?.separation ?? 0;
        const preferDrop = target && !urgent;
        const pathLength = preferDrop && target.isChest ? Math.min(lookahead, Math.max(16, targetDistance)) : lookahead;
        let best = stationary;
        let bestScore = -currentRisk.warning * 46 - currentRisk.contact * 12 - currentRisk.crowd * .24;
        if (settings.walk && !preferDrop) bestScore -= 5;

        for (const direction of directions) {
            const path = candidatePath(field, position, direction, pathLength);
            if (path.length < 2) continue;
            const end = path.at(-1);
            const risk = riskAt(end, enemies, hazards);
            let crossingWarning = 0;
            let crossingContact = 0;
            for (const step of path.slice(0, -1)) {
                const sample = riskAt(step, enemies, hazards);
                crossingWarning = Math.max(crossingWarning, sample.warning - currentRisk.warning);
                crossingContact = Math.max(crossingContact, sample.contact - currentRisk.contact);
            }
            const progress = preferDrop ? targetDistance - distance(end, target.drop) : 0;
            const heading = direction.x * planner.patrol.x + direction.y * planner.patrol.y;
            const patrolBonus = settings.walk && !urgent && !preferDrop ? heading * 12 + path.length : 0;
            const continuity = direction === planner.direction ? 3 : 0;
            const score = progress + patrolBonus + continuity - risk.warning * 46 - crossingWarning * 57
                - risk.contact * 12 - crossingContact * 15 - risk.crowd * .24;
            if (score <= bestScore) continue;
            bestScore = score;
            best = direction;
        }
        return { direction: best, urgent };
    }

    function observeProgress(target, urgent, now) {
        if (urgent || !target) {
            planner.progress = null;
            return;
        }
        const previous = planner.progress;
        if (previous?.drop !== target.drop || previous.distance - target.separation > 16) {
            planner.progress = { drop: target.drop, distance: target.separation, since: now };
        } else if (now - previous.since > 2100) {
            planner.ignored.set(target.drop, now + 5000);
            planner.progress = null;
        }
    }

    function pause(message) {
        releaseMovement();
        setStatus(message);
    }

    function tick() {
        const now = performance.now();
        if (!connected && now >= probeAt) {
            probeAt = now + 1500;
            void connect();
        }
        if (!enabled) return;
        if (document.hidden || !document.hasFocus()) return pause('窗口未聚焦，已暂停');
        if (!settings.walk && !settings.loot) return pause('请选择要启用的功能');
        if (incompatible) return pause('当前游戏版本暂不兼容');
        if (!shown(document.getElementById('field-hud'))) return pause('等待进入副本');
        const field = scene;
        if (!field || now - sceneTime > 750) return pause('等待副本画面');
        if (field.pvp) return pause('当前为 PvP 对局');
        if (field.over || field.hp <= 0) return pause('本局已结束');
        if (field.paused || field.duoWait || screenBlocked()) return pause('游戏暂停或正在等待选择');
        if (field.bossRoot > 0 || field.leap || field.cartRun) return pause('等待角色恢复移动');
        if (!field.map || !Array.isArray(field.enemies) || !Array.isArray(field.pickups) || !Array.isArray(field.teles)
            || typeof field.map.walkable !== 'function' || typeof field.map.project !== 'function') return pause('无法读取副本画面');

        if (field !== run) {
            releaseMovement();
            run = field;
            planner = newPlanner();
        }
        const position = { x: field.px, y: field.py };
        if (!point(position)) return pause('等待角色出现');
        const enemies = field.enemies.filter(enemy => !enemy.dead && point(enemy)
            && (enemy.brain || distance(position, enemy) < 300));
        const hazards = hazardList(field, enemies);
        const target = settings.loot ? pickTarget(field, position, now) : null;
        const { direction, urgent } = chooseDirection(field, position, target, enemies, hazards, now);
        observeProgress(target, urgent, now);
        setMovement(direction.keys);
        planner.direction = direction;
        if (urgent) setStatus(settings.walk ? '避开怪物或技能范围' : '附近有危险，等待拾取');
        else if (target) setStatus(direction === stationary ? '等待安全的拾取路线'
            : target.isChest ? '正在接近宝箱' : '正在接近掉落物');
        else setStatus(settings.walk ? '正在走位' : '等待掉落');
    }

    function safelyTick() {
        try { tick(); } catch (error) {
            setEnabled(false, '副本读取异常，已停止');
            console.warn('[Ragna Survivors 刷图助手]', error);
        }
    }

    window.setInterval(safelyTick, 100);
    safelyTick();
})();

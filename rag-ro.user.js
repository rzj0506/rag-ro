// ==UserScript==
// @name         Ragna Survivors 刷图助手
// @namespace    https://github.com/rzj0506/rag-ro
// @version      0.1.13
// @description  副本自动走位、拾取、结算带回、触发祭坛和定时触发绯红之树。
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

    const tickInterval = 100;
    const sceneTimeout = 750;
    const hazardHitMargin = 8;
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
    const cardinalDirections = directions.filter(direction => direction.x === 0 || direction.y === 0);
    const stationary = { x: 0, y: 0, keys: [] };
    const targetTypes = {
        drop: { priority: 0, label: '掉落物' },
        shrine: { priority: 1, label: '祭坛' },
        chest: { priority: 2, label: '宝箱' },
        supply: { priority: 3, label: '补给箱' },
        lucky: { priority: 4, label: '幸运宝箱' },
        tree: { priority: 5, label: '绯红之树' },
    };
    const carryGroups = {
        card: '卡片', relic: '遗物', highGear: '史诗／传说装备', atlas: '开荒资源',
        pet: '宠物蛋', rareGear: '稀有装备', material: '材料与消耗品', gear: '普通装备',
    };
    const carryModes = ['off', 'select', 'return'];
    const carryRarities = [
        /^(?:common|comum|普通|常見|常见)$/,
        /^(?:rare|raro|稀有|罕見|罕见)$/,
        /^(?:epic|epico|史詩|史诗)$/,
        /^(?:legendary|lendario|傳說|传说)$/,
    ];
    const heldKeys = new Set();
    const luckyClicks = new WeakSet();
    const treeRetryAt = new WeakMap();
    const treeRewards = new WeakMap();
    const attemptedModules = new Set();
    const saved = loadSettings();
    const settings = {
        walk: saved.walk !== false, loot: saved.loot !== false, shrine: saved.shrine !== false,
        treeMinutes: validMinutes(saved.treeMinutes), collapsed: saved.collapsed !== false, position: saved.position,
        carryMode: carryModes.includes(saved.carryMode) ? saved.carryMode : 'select',
        carryFill: saved.carryFill !== false, carryOrder: validCarryOrder(saved.carryOrder),
    };
    let enabled = false;
    let scene;
    let sceneTime = 0;
    let nextTickAt = 0;
    let connected = false;
    let incompatible = false;
    let probeAt = 0;
    let run;
    let planner = newPlanner();
    let carryResult;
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

    function validMinutes(value) {
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    function validCarryOrder(value) {
        const order = Array.isArray(value) ? value.filter(key => Object.hasOwn(carryGroups, key)) : [];
        return [...new Set([...order, ...Object.keys(carryGroups)])];
    }

    function newPlanner() {
        return {
            direction: stationary, patrol: directions[0], turnAt: 0, ignored: new WeakMap(),
            progress: null, route: null, preparingTree: null, ritualOrbit: null,
        };
    }

    function mountPanel() {
        const host = document.createElement('div');
        host.id = panelId;
        Object.assign(host.style, { position: 'fixed', zIndex: '2147483647', top: '12px', left: '12px' });
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { color: #edf1ff; font: 13px/1.4 system-ui, sans-serif; color-scheme: dark; }
                section { width: min(248px, calc(100vw - 16px)); box-sizing: border-box; background: #151926;
                    border: 1px solid #515978; border-radius: 12px; box-shadow: 0 6px 22px #0008; }
                section.collapsed { width: min(204px, calc(100vw - 16px)); }
                header { display: flex; align-items: center; justify-content: space-between; gap: 6px;
                    padding: 7px 9px; cursor: grab; user-select: none; touch-action: none; }
                header:active { cursor: grabbing; }
                header strong { display: block; white-space: nowrap; }
                .run-state, small { color: #aeb9d6; font-size: 12px; }
                .run-state[data-running="true"] { color: #aaf0dc; }
                .actions { display: flex; gap: 6px; }
                main { border-top: 1px solid #353c54; padding: 10px 12px; display: grid; gap: 9px;
                    max-height: calc(100vh - 68px); overflow-y: auto; }
                main[hidden] { display: none; }
                .options { display: flex; gap: 8px; flex-wrap: wrap; }
                label { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; }
                input { margin: 0; accent-color: #8fdec8; }
                input[type="number"] { width: 4.6em; box-sizing: border-box; padding: 3px 5px;
                    border: 1px solid #515978; border-radius: 4px; background: #111521; color: inherit; font: inherit; }
                .carry { border-top: 1px solid #353c54; padding-top: 7px; }
                .carry summary { cursor: pointer; }
                .carry-controls { display: grid; gap: 5px; margin-top: 6px; }
                .carry select { max-width: 100%; background: #111521; border: 1px solid #515978;
                    border-radius: 4px; color: inherit; font: inherit; }
                .carry-order { display: grid; gap: 2px; padding-left: 1.5em; margin: 4px 0; }
                .carry-order li { cursor: grab; padding-left: 2px; }
                .carry-order li div { display: flex; align-items: center; gap: 4px; }
                .carry-order li span { flex: 1; }
                .carry-order li button { padding: 0 5px; }
                .carry-order button:disabled { opacity: .35; cursor: default; }
                button { padding: 4px 7px; border: 1px solid #8fdec8; border-radius: 6px; white-space: nowrap;
                    background: #aaf0dc; color: #14282e; font: inherit; font-weight: 700; cursor: pointer; }
                button[aria-pressed="true"] { background: #1d343d; color: #bdffec; }
                .fold { border-color: #515978; background: #22293b; color: #edf1ff; }
                output { min-height: 1.4em; color: #c4cee7; overflow-wrap: anywhere; }
            </style>
            <section aria-label="Ragna Survivors 刷图助手">
                <header title="按住拖动">
                    <div><strong>刷图助手</strong><span class="run-state" data-running="false" role="status">已停止</span></div>
                    <div class="actions">
                        <button class="toggle" type="button" title="F8 启停" aria-pressed="false">启动</button>
                        <button class="fold" type="button" aria-expanded="false" aria-controls="assistant-options">展开</button>
                    </div>
                </header>
                <main id="assistant-options" hidden>
                    <div class="options">
                        <label><input type="checkbox" data-setting="walk">自动走位</label>
                        <label><input type="checkbox" data-setting="loot">自动拾取</label>
                        <label><input type="checkbox" data-setting="shrine">自动祭坛</label>
                    </div>
                    <div>
                        <label>绯红之树 <input class="tree-minutes" type="number" min="0" step="any" inputmode="decimal"
                            aria-describedby="tree-minutes-hint"> 分钟</label>
                        <br><small id="tree-minutes-hint">按副本计时，提前前往，0 为关闭</small>
                    </div>
                    <details class="carry">
                        <summary>结算带回</summary>
                        <div class="carry-controls">
                            <label>模式
                                <select class="carry-mode">
                                    <option value="off">关闭</option>
                                    <option value="select">自动选好，手动返回</option>
                                    <option value="return">自动带走并返回</option>
                                </select>
                            </label>
                            <label><input type="checkbox" class="carry-fill">缺项时按优先级补位</label>
                            <small>拖动或用箭头调整补位顺序</small>
                            <ol class="carry-order"></ol>
                            <button type="button" class="fold carry-reset">恢复默认顺序</button>
                        </div>
                    </details>
                    <output aria-live="polite">已停止</output>
                </main>
            </section>`;
        const frame = shadow.querySelector('section');
        const handle = shadow.querySelector('header');
        const toggle = shadow.querySelector('.toggle');
        const fold = shadow.querySelector('.fold');
        const details = shadow.querySelector('main');
        const runState = shadow.querySelector('.run-state');
        const minutes = shadow.querySelector('.tree-minutes');
        const status = shadow.querySelector('output');
        const carryMode = shadow.querySelector('.carry-mode');
        const carryFill = shadow.querySelector('.carry-fill');
        const carryOrder = shadow.querySelector('.carry-order');
        carryMode.value = settings.carryMode;
        carryFill.checked = settings.carryFill;
        carryMode.addEventListener('change', () => {
            settings.carryMode = carryMode.value;
            saveSettings();
        });
        carryFill.addEventListener('change', () => {
            settings.carryFill = carryFill.checked;
            saveSettings();
        });
        const moveCarryGroup = (from, to) => {
            if (from === to || from < 0 || to < 0 || to >= settings.carryOrder.length) return;
            const [group] = settings.carryOrder.splice(from, 1);
            settings.carryOrder.splice(to, 0, group);
            saveSettings();
            renderCarryOrder(to);
        };
        const renderCarryOrder = focusIndex => {
            carryOrder.replaceChildren(...settings.carryOrder.map((key, index) => {
                const row = document.createElement('li');
                const layout = document.createElement('div');
                const label = document.createElement('span');
                label.textContent = carryGroups[key];
                row.draggable = true;
                row.addEventListener('dragstart', event => {
                    event.dataTransfer.setData('application/x-rag-ro-carry-group', key);
                    event.dataTransfer.effectAllowed = 'move';
                });
                row.addEventListener('dragover', event => {
                    if (event.dataTransfer.types.includes('application/x-rag-ro-carry-group')) event.preventDefault();
                });
                row.addEventListener('drop', event => {
                    event.preventDefault();
                    const from = settings.carryOrder.indexOf(event.dataTransfer.getData('application/x-rag-ro-carry-group'));
                    moveCarryGroup(from, index);
                });
                layout.append(label);
                for (const [offset, symbol, description] of [[-1, '↑', '上移'], [1, '↓', '下移']]) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'fold';
                    button.textContent = symbol;
                    button.setAttribute('aria-label', `${description}${carryGroups[key]}`);
                    button.disabled = !settings.carryOrder[index + offset];
                    button.addEventListener('click', () => moveCarryGroup(index, index + offset));
                    layout.append(button);
                }
                row.append(layout);
                return row;
            }));
            carryOrder.children[focusIndex]?.querySelector('button:not(:disabled)')?.focus();
        };
        shadow.querySelector('.carry-reset').addEventListener('click', () => {
            settings.carryOrder = validCarryOrder();
            saveSettings();
            renderCarryOrder();
        });
        renderCarryOrder();
        const renderFold = () => {
            frame.classList.toggle('collapsed', settings.collapsed);
            details.hidden = settings.collapsed;
            fold.textContent = settings.collapsed ? '展开' : '折叠';
            fold.setAttribute('aria-expanded', String(!settings.collapsed));
        };
        renderFold();
        toggle.addEventListener('click', () => setEnabled(!enabled));
        minutes.value = String(settings.treeMinutes);
        const saveTreeMinutes = () => {
            const value = validMinutes(minutes.valueAsNumber);
            if (value === settings.treeMinutes) return;
            settings.treeMinutes = value;
            planner.preparingTree = null;
            saveSettings();
        };
        minutes.addEventListener('input', () => {
            if (!minutes.validity?.badInput) saveTreeMinutes();
        });
        minutes.addEventListener('change', () => {
            saveTreeMinutes();
            minutes.value = String(settings.treeMinutes);
        });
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
        fold.addEventListener('click', () => {
            const { left, top } = host.getBoundingClientRect();
            settings.collapsed = !settings.collapsed;
            renderFold();
            settings.position = place(left, top);
            saveSettings();
        });
        shadow.querySelector('.carry').addEventListener('toggle', () => {
            const { left, top } = host.getBoundingClientRect();
            place(left, top);
        });
        let drag;
        handle.addEventListener('pointerdown', event => {
            if (!event.isPrimary || event.button !== 0 || event.target.closest('button')) return;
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
        return { toggle, status, runState };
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
        panel.runState.textContent = active ? '运行中' : '已停止';
        panel.runState.dataset.running = String(active);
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
    document.addEventListener('click', event => {
        if (event.isTrusted && carryResult && event.target instanceof Element
            && event.target.closest('#res-bag .bag-it, #res-back')) carryResult.manual = true;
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
                const now = performance.now();
                if (enabled && (scene !== this || now - sceneTime > sceneTimeout)) releaseMovement();
                const result = Reflect.apply(update, this, args);
                scene = this;
                sceneTime = performance.now();
                if (enabled && (this.paused || this.over)) releaseMovement();
                if (enabled && sceneTime >= nextTickAt) safelyTick();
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
        if (Array.isArray(field.batalha?.live)) {
            const types = { c: 'ring', b: 'band', n: 'cone', l: 'line' };
            const cell = tileSize(field);
            const time = field.time;
            for (const entry of field.batalha.live) {
                const strike = entry?.s;
                // Keep the dashed future pattern and the tracking marker available until they become active.
                if (!Array.isArray(strike?.areas) || strike.done || time < strike.t0 || time < strike.tf
                    || time > strike.t1 || (strike.follow && time < strike.lockAt)) continue;
                for (const area of strike.areas) {
                    if (!point(area) || !Object.hasOwn(types, area.k)) continue;
                    hazards.push({
                        s: types[area.k], x: area.x * cell, y: area.y * cell,
                        r: area.r * cell, r0: (area.r0 ?? 0) * cell, len: area.len * cell, w: (area.w ?? 0) * cell,
                        vx: area.vx, vy: area.vy, a: area.a, spread: area.s,
                    });
                }
            }
        }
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
        for (const hazard of hazards) warning += Math.max(0, 13 - hazardClearance(position, hazard));
        for (const enemy of enemies) {
            const space = (enemy.radius ?? 12) + (enemy.kind === 'mob' ? 26 : 43);
            const separation = distance(position, enemy);
            contact = Math.max(contact, space - separation);
            crowd += Math.max(0, space + 45 - separation);
        }
        return { warning, contact, crowd };
    }

    function canAffordChest(field) {
        const cost = field.chestPrice ?? (typeof field.chestCost === 'function' ? field.chestCost() : field.chestCost);
        const price = Number.isFinite(cost) ? cost
            : Number(document.getElementById('chest-cost')?.textContent.match(/\d+/)?.[0]);
        return !Number.isFinite(price) || !Number.isFinite(field.zeny) || field.zeny >= price;
    }

    function withinShrine(target) {
        if (target?.type !== 'shrine') return false;
        const size = target.drop.ring?.size;
        const radius = Number.isFinite(size) && size > 0 ? size : 45;
        return target.separation <= radius * .9;
    }

    function pickTarget(field, position, now) {
        const magnet = Math.max(18, 90 * (field.pickupMul || 1));
        let best = null;

        function consider(drop, type) {
            if (!point(drop) || drop.dead || drop.view?.destroyed || (planner.ignored.get(drop) ?? 0) > now) return;
            const { priority } = targetTypes[type];
            if (best && best.priority > priority) return;
            if (type === 'chest' && (drop.opened || (!drop.free && !canAffordChest(field)))) return;
            if (type === 'lucky' && drop.tried > 0) return;
            const separation = distance(position, drop);
            let rank = separation;
            if (type === 'drop') {
                if (drop.petPull || separation > 650 || (drop.pulled && separation < magnet)) return;
                const screen = field.map.project(drop.x, drop.y, 0);
                if (!(screen.x >= 0 && screen.x <= innerWidth && screen.y >= 0 && screen.y <= innerHeight)) return;
                rank -= drop.kind === 'item' ? 160 : drop.kind === 'xp' ? 35 : 0;
            }
            if (best?.priority === priority && rank >= best.rank) return;
            best = { drop, separation, type, priority, rank };
        }

        if (settings.shrine && Array.isArray(field.explore?.shrines)) {
            for (const shrine of field.explore.shrines) consider(shrine, 'shrine');
        }
        if (withinShrine(best) || !settings.loot) return best;
        if (field.roletaOn !== false && Array.isArray(field.roletas)) {
            for (const chest of field.roletas) consider(chest, 'lucky');
        }
        if (Array.isArray(field.crates)) {
            for (const crate of field.crates) consider(crate, 'supply');
        }
        if (Array.isArray(field.chests)) {
            for (const chest of field.chests) consider(chest, 'chest');
        }
        for (const drop of field.pickups) consider(drop, drop?.kind === 'chest' ? 'chest' : 'drop');
        return best;
    }

    function walkable(field, x, y) {
        return field.map.walkable(x, y) && !field.ninho?.blocked(x, y);
    }

    function clearLine(field, start, end, blocked) {
        const steps = Math.ceil(distance(start, end) / 8);
        let previousY = start.y;
        for (let step = 1; step <= steps; step++) {
            const x = start.x + (end.x - start.x) * step / steps;
            const y = start.y + (end.y - start.y) * step / steps;
            if (!walkable(field, x, previousY) || !walkable(field, x, y) || blocked?.({ x, y })) return false;
            previousY = y;
        }
        return true;
    }

    function* findLootRoute(field, position, target) {
        const map = field.map;
        const { gatWidth: width, gatHeight: height } = map.meta ?? {};
        if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0
            || typeof map.cell !== 'function' || typeof map.cellToLogic !== 'function') return [];
        const { drop, ritual } = target;
        const start = map.cell(position.x, position.y);
        const goal = map.cell(drop.x, drop.y);
        if (start < 0 || goal < 0) return [];

        // The tree accepts taps within five tiles. Leave one tile of margin for movement.
        const reach = ritual ? tileSize(field) * 4 : 24;
        const visitLimit = ritual ? width * height : 6400;
        const goalX = goal % width;
        const goalY = Math.floor(goal / width);
        const remaining = cell => Math.abs(cell % width - goalX) + Math.abs(Math.floor(cell / width) - goalY);
        const queue = [];
        const first = remaining(start);
        queue[first] = [{ cell: start, steps: 0 }];
        const costs = new Map([[start, 0]]);
        const previous = new Map([[start, -1]]);
        for (let score = first, visited = 0; score < queue.length && visited < visitLimit;) {
            const entry = queue[score]?.pop();
            if (!entry) {
                score++;
                continue;
            }
            const { cell, steps } = entry;
            if (costs.get(cell) !== steps) continue;
            visited++;
            // Keep spanning the forest across ticks without blocking a game frame.
            if (ritual && visited % 1600 === 0) yield;
            const column = cell % width;
            const row = Math.floor(cell / width);
            if (distance(map.cellToLogic(column, row), drop) <= reach) {
                const path = [];
                for (let step = cell; step !== start; step = previous.get(step)) {
                    path.push(map.cellToLogic(step % width, Math.floor(step / width)));
                }
                return path.reverse();
            }
            for (const direction of cardinalDirections) {
                const x = column + direction.x;
                const y = row + direction.y;
                const next = y * width + x;
                const nextSteps = steps + 1;
                if (x < 0 || x >= width || y < 0 || y >= height || (costs.get(next) ?? Infinity) <= nextSteps) continue;
                const center = map.cellToLogic(x, y);
                if (!walkable(field, center.x, center.y)) continue;
                costs.set(next, nextSteps);
                previous.set(next, cell);
                (queue[nextSteps + remaining(next)] ??= []).push({ cell: next, steps: nextSteps });
            }
        }
        return [];
    }

    function lootWaypoint(field, position, target, now) {
        if (!target || target.type === 'drop' || clearLine(field, position, target.drop)) {
            planner.route = null;
            return target?.drop;
        }

        if (planner.route?.drop !== target.drop) {
            planner.route = { drop: target.drop, path: [], index: 0, retryAt: now, search: null };
        }
        const route = planner.route;
        if (route.path[route.index]) {
            while (route.index + 1 < route.path.length
                && clearLine(field, position, route.path[route.index + 1])) route.index++;
            const waypoint = route.path[route.index];
            if (clearLine(field, position, waypoint)) return waypoint;
        }
        if (now < route.retryAt) return null;
        route.search ??= findLootRoute(field, position, target);
        const result = route.search.next();
        if (!result.done) return null;
        route.search = null;
        route.path = result.value;
        route.index = 0;
        route.retryAt = now + 900;
        const waypoint = route.path[0];
        return waypoint && clearLine(field, position, waypoint) ? waypoint : null;
    }

    function terrainPressure(field, position, crowd) {
        let pressure = 0;
        let exits = 0;
        for (const direction of directions) {
            let step = 12;
            for (; step <= 132; step += 12) {
                if (!walkable(field, position.x + direction.x * step, position.y + direction.y * step)) break;
            }
            if (step > 132) exits++;
            else pressure += (144 - step) / 8;
        }
        return (pressure + Math.max(0, 3 - exits) * 10) * (.75 + Math.min(1.25, crowd / 50));
    }

    function candidatePath(field, position, direction, lookahead) {
        const samples = [];
        for (let step = 8; step <= lookahead; step += 8) {
            const x = position.x + direction.x * step;
            const y = position.y + direction.y * step;
            const previousY = samples.at(-1)?.y ?? position.y;
            if (!walkable(field, x, previousY) || !walkable(field, x, y)) break;
            samples.push({ x, y });
        }
        return samples;
    }

    function tileSize(field) {
        const size = field.map.width / field.map.meta?.gatWidth;
        return Number.isFinite(size) && size > 0 ? size : 25;
    }

    function scheduledTree(field, position) {
        const ritual = field.ritual;
        const secondsLeft = settings.treeMinutes * 60 - field.time;
        if (settings.treeMinutes === 0 || !Number.isFinite(secondsLeft)
            || (ritual?.phase !== 'idle' && ritual?.phase !== 'asking')
            || !point(ritual.treeAt) || typeof ritual.near !== 'function' || typeof ritual.padTap !== 'function') return null;

        const separation = distance(position, ritual.treeAt);
        const near = ritual.near();
        if (secondsLeft > 0 && planner.preparingTree !== ritual) {
            const speed = field.baseSpeed * field.moveMul;
            const pace = Number.isFinite(speed) && speed > 0 ? speed : 170;
            const gameSpeed = Number.isFinite(field.fast) && field.fast > 0 ? field.fast : 1;
            const lead = near ? 15 : Math.max(45, separation / pace * gameSpeed * 3 + 25);
            if (secondsLeft > lead) return null;
        }
        planner.preparingTree = ritual;
        return { drop: ritual.treeAt, separation, type: 'tree', ritual, near, secondsLeft, due: secondsLeft <= 0 };
    }

    function activeRitualArea(field) {
        const ritual = field.ritual;
        const settling = ritual?.phase === 'ending';
        if ((!settling && ritual?.phase !== 'active') || !point(ritual.treeAt)) return null;
        const groundRadius = ritual.rad * tileSize(field);
        const ringSize = ritual.ring?.size;
        const radius = Number.isFinite(ringSize) && ringSize > 0 ? ringSize : groundRadius;
        if (!Number.isFinite(radius) || radius <= 0) return null;
        const nextWaveIn = ritual.W?.[ritual.wave]?.at - ritual.rt;
        return { center: ritual.treeAt, radius, active: true, settling,
            regroup: !settling && nextWaveIn >= 0 && nextWaveIn <= 1.6 };
    }

    function ritualLureDirection(arena, enemies) {
        let x = 0;
        let y = 0;
        let total = 0;
        for (const enemy of enemies) {
            if (!enemy.rit) continue;
            const dx = arena.center.x - enemy.x;
            const dy = arena.center.y - enemy.y;
            const separation = Math.hypot(dx, dy);
            if (separation <= arena.radius || separation > arena.radius * 1.9) continue;
            const weight = enemy.rit === 3 ? 5 : enemy.rit === 2 ? 3 : 1;
            x += dx / separation * weight;
            y += dy / separation * weight;
            total += weight;
        }
        return total ? { x: x / total, y: y / total } : null;
    }

    function ritualWaypoint(field, arena, position, hazards, urgent, now, lure) {
        const { center, radius } = arena;
        const count = directions.length;
        let orbit = planner.ritualOrbit;
        if (orbit?.center !== center || orbit.radius !== radius || orbit.active !== arena.active) {
            const angle = Math.atan2(position.y - center.y, position.x - center.x);
            const index = (Math.round(angle / (2 * Math.PI / count)) + count) % count;
            orbit = planner.ritualOrbit = {
                center, radius, active: arena.active, index, waypoint: null, stretchAt: now, stretchIndex: null, stretching: false,
            };
        }
        const blocked = !urgent && hazards.length
            ? step => hazards.some(hazard => hazardClearance(step, hazard) < 13) : null;
        const previous = orbit.waypoint;
        const centerApproach = arena.regroup ? radius * .14 : radius * .35;
        if (!urgent && (arena.regroup || (arena.active && !previous))
            && distance(position, center) > centerApproach && clearLine(field, position, center, blocked)) return center;
        const crossing = arena.active && !arena.regroup;
        const arrival = crossing ? Math.min(12, radius * .1) : Math.min(16, radius * .1);
        if (previous) {
            const remaining = distance(position, previous);
            if (orbit.stretching && remaining <= arrival) {
                orbit.stretching = false;
                orbit.stretchAt = now + 2200;
                orbit.stretchIndex = orbit.index;
            }
            if (orbit.remaining - remaining > 8) {
                orbit.remaining = remaining;
                orbit.advancedAt = now;
            }
            const nearCenter = distance(previous, center) <= radius * .5;
            const towardPack = lure && ((previous.x - center.x) * lure.x + (previous.y - center.y) * lure.y) < -radius * .28;
            if (remaining > (previous === center ? 8 : arrival) && now - orbit.advancedAt < 1500
                && (!arena.regroup || nearCenter) && (!towardPack || orbit.stretching)
                && (!crossing || now < orbit.stretchAt || orbit.stretching)
                && clearLine(field, position, previous, blocked)) return previous;
        }

        // Use short crossings near the tree, with occasional longer crossings in opposite directions.
        const stretch = crossing && now >= orbit.stretchAt;
        const stride = crossing ? count / 2 : 1;
        const first = (stretch && orbit.stretchIndex !== null ? orbit.stretchIndex + stride
            : orbit.index + (previous ? stride : 0)) % count;
        const order = directions.map((_, offset) => (first + offset) % count);
        if (lure && !stretch) {
            const preferred = directions[first];
            const x = preferred.x + lure.x * 2.5;
            const y = preferred.y + lure.y * 2.5;
            order.sort((a, b) => (directions[b].x - directions[a].x) * x + (directions[b].y - directions[a].y) * y);
        }
        const tile = tileSize(field);
        const inner = Math.min(.56, tile * 2.8 / radius);
        const extended = Math.min(.8, tile * 4.7 / radius);
        const fractions = arena.regroup ? [.25, .2, 0]
            : crossing ? stretch ? [extended, inner, 0] : [inner, 0] : [.85, .65, 0];
        for (const fraction of fractions) {
            const slots = fraction === 0 ? 1 : count;
            for (let offset = 0; offset < slots; offset++) {
                const index = order[offset];
                const direction = directions[index];
                const waypoint = fraction === 0 ? center
                    : { x: center.x + direction.x * radius * fraction, y: center.y + direction.y * radius * fraction };
                const remaining = distance(position, waypoint);
                const minLeg = crossing ? Math.min(radius * .55, tile * (fraction > 0 && previous !== center ? 3.5 : 1.8)) : radius * .4;
                if (remaining <= (fraction === 0 ? 8 : arrival) || (previous && distance(previous, waypoint) < minLeg)
                    || !clearLine(field, position, waypoint, blocked)) continue;
                orbit.index = index;
                orbit.waypoint = waypoint;
                orbit.remaining = remaining;
                orbit.advancedAt = now;
                orbit.stretching = stretch && fraction === extended;
                if (stretch && !orbit.stretching) orbit.stretchAt = now + 600;
                return waypoint;
            }
        }
        return null;
    }

    function ritualPatrol(arena, position, separation, lure) {
        const tangent = separation >= 12 ? {
            x: (arena.center.y - position.y) / separation,
            y: (position.x - arena.center.x) / separation,
        } : planner.patrol;
        return lure ? { x: tangent.x + .6 * lure.x, y: tangent.y + .6 * lure.y } : tangent;
    }

    function ritualEdgePenalty(separation, radius) {
        return Math.max(0, separation - radius * .83) * 1.5 + Math.max(0, separation - radius * .9) * 5;
    }

    function chooseDirection(field, position, target, enemies, hazards, now, arena) {
        const currentRisk = riskAt(position, enemies, hazards);
        const holding = withinShrine(target);
        const avoidingGround = currentRisk.warning > 0;
        const urgent = avoidingGround || currentRisk.contact > 0 || (holding && currentRisk.crowd > 28);
        if (holding && !urgent) return { direction: stationary, urgent, holding };
        if (!settings.walk && (urgent || !target)) return { direction: stationary, urgent };
        if (now >= planner.turnAt) {
            const index = directions.indexOf(planner.direction);
            planner.patrol = directions[(index + directions.length + (index < 0 ? 1 : 2)) % directions.length];
            planner.turnAt = now + 1900;
        }

        const speed = field.baseSpeed * field.moveMul;
        const lookahead = Number.isFinite(speed) ? Math.max(32, Math.min(72, speed * .32)) : 48;
        const ritualDistance = arena ? distance(position, arena.center) : 0;
        const insideRitual = arena && ritualDistance <= arena.radius;
        const returning = arena && !insideRitual;
        const moveTarget = returning ? { drop: arena.center, type: 'tree' } : target;
        const goingToTree = target?.type === 'tree';
        const lure = insideRitual && arena.active && !arena.regroup ? ritualLureDirection(arena, enemies) : null;
        const orbitWaypoint = insideRitual ? ritualWaypoint(field, arena, position, hazards, urgent, now, lure) : null;
        const waypoint = orbitWaypoint ?? (urgent && !goingToTree ? null : lootWaypoint(field, position, moveTarget, now));
        if (goingToTree && !waypoint && !urgent) return { direction: stationary, urgent, waypoint };
        const followingRoute = goingToTree || returning || Boolean(orbitWaypoint);
        const targetDistance = waypoint ? distance(position, waypoint) : 0;
        const stepDistance = Number.isFinite(speed) ? speed * tickInterval / 1000 : 16;
        const committedSteps = Math.max(1, Math.ceil(stepDistance / 8));
        const minPathLength = orbitWaypoint || hazards.length ? Math.max(16, committedSteps * 8) : 16;
        const pathLength = waypoint && moveTarget?.type !== 'drop'
            ? Math.min(lookahead, Math.max(minPathLength, targetDistance)) : lookahead;
        const clearHazards = hazards.filter(hazard => hazardClearance(position, hazard) >= hazardHitMargin);
        const patrol = arena ? ritualPatrol(arena, position, ritualDistance, lure) : planner.patrol;
        const terrainWeight = followingRoute && waypoint ? .5 : 1;
        let best = stationary;
        let bestGroundRisk = currentRisk.warning;
        let bestAdvancesSafely = false;
        let bestScore = -currentRisk.warning * 46 - currentRisk.contact * 12 - currentRisk.crowd * .5;
        if (settings.walk) bestScore -= terrainPressure(field, position, currentRisk.crowd) * terrainWeight;
        if (insideRitual) bestScore -= ritualEdgePenalty(ritualDistance, arena.radius);
        if (settings.walk && !waypoint) bestScore -= 5;

        for (const direction of directions) {
            const path = candidatePath(field, position, direction, pathLength);
            if (path.length < (followingRoute ? 1 : 2)) continue;
            const entersHazard = path.slice(0, committedSteps)
                .some(step => clearHazards.some(hazard => hazardClearance(step, hazard) < hazardHitMargin));
            if (entersHazard && clearHazards.length === hazards.length) continue;
            const end = path.at(-1);
            const endRitualDistance = insideRitual ? distance(end, arena.center) : 0;
            const boundary = arena?.active ? (urgent ? 1 : .86) : .94;
            if (insideRitual && (arena.active || !urgent)
                && endRitualDistance > Math.max(ritualDistance, arena.radius * boundary)) continue;
            const risk = riskAt(end, enemies, hazards);
            let crossingWarning = 0;
            let crossingContact = 0;
            for (const step of path.slice(0, -1)) {
                const sample = riskAt(step, enemies, hazards);
                crossingWarning = Math.max(crossingWarning, sample.warning - currentRisk.warning);
                crossingContact = Math.max(crossingContact, sample.contact - currentRisk.contact);
            }
            const progress = waypoint ? (targetDistance - distance(end, waypoint)) * (urgent ? .2 : 1) : 0;
            const advancesSafely = followingRoute && progress > 0 && !risk.warning && !risk.contact
                && !crossingWarning && !crossingContact;
            const heading = direction.x * patrol.x + direction.y * patrol.y;
            const patrolBonus = !urgent && orbitWaypoint ? heading * 5
                : settings.walk && !urgent && !waypoint ? heading * 12 + path.length : 0;
            const continuity = direction === planner.direction ? 3 : 0;
            const terrain = settings.walk ? terrainPressure(field, end, risk.crowd) * terrainWeight : 0;
            const edge = insideRitual ? ritualEdgePenalty(endRitualDistance, arena.radius) : 0;
            const groundRisk = risk.warning + crossingWarning + (entersHazard ? 13 : 0);
            const score = progress + patrolBonus + continuity - risk.warning * 46 - crossingWarning * 57
                - risk.contact * 12 - crossingContact * 15 - risk.crowd * .5 - terrain - edge;
            if (avoidingGround && groundRisk > bestGroundRisk) continue;
            if ((!avoidingGround || groundRisk === bestGroundRisk)
                && (advancesSafely === bestAdvancesSafely ? score <= bestScore : !advancesSafely)) continue;
            bestScore = score;
            bestGroundRisk = groundRisk;
            best = direction;
            bestAdvancesSafely = advancesSafely;
        }
        return { direction: best, urgent, waypoint, avoidingGround };
    }

    function observeProgress(target, position, waypoint, suspended, now) {
        if (suspended || !target || (target.type === 'tree' && !waypoint)) {
            planner.progress = null;
            return;
        }
        const detour = waypoint && waypoint !== target.drop ? waypoint : null;
        const separation = detour ? distance(position, detour) : target.separation;
        const previous = planner.progress;
        if (previous?.drop !== target.drop || previous.detour?.x !== detour?.x || previous.detour?.y !== detour?.y
            || previous.distance - separation > 16) {
            planner.progress = { drop: target.drop, detour, distance: separation, since: now };
        } else if (now - previous.since > 2100) {
            if (target.type === 'tree') planner.route = null;
            else planner.ignored.set(target.drop, now + 5000);
            planner.progress = null;
        }
    }

    function pause(message) {
        releaseMovement();
        setStatus(message);
    }

    function triggerTree(ritual, now) {
        if (ritual.phase !== 'idle' || now < (treeRetryAt.get(ritual) ?? 0)) return;
        if (!ritual.padTap()) return;
        treeRetryAt.set(ritual, now + 3000);
        for (let tap = 1; tap < 3 && ritual.phase === 'idle' && ritual.clicks?.length !== 0; tap++) {
            if (!ritual.padTap()) break;
        }
    }

    function observeTreeReward(ritual) {
        let reward = treeRewards.get(ritual);
        if (!reward && (ritual?.phase === 'active' || ritual?.phase === 'ending')) {
            reward = { opened: false, attempts: 0, retryAt: 0 };
            treeRewards.set(ritual, reward);
        }
        if (reward && ritual.shopOpen) reward.opened = true;
        return reward;
    }

    function rewardTreeTarget(ritual, reward, position, now) {
        if (!reward || reward.opened || ritual.phase !== 'done' || !point(ritual.treeAt)
            || typeof ritual.near !== 'function' || typeof ritual.padTap !== 'function') return null;
        if (!ritual.opening && reward.attempts >= 3 && now >= reward.retryAt) return null;
        const near = ritual.near();
        if (near && !ritual.opening && now >= reward.retryAt && reward.attempts < 3) {
            reward.attempts++;
            reward.retryAt = now + 2500;
            ritual.padTap();
            if (ritual.shopOpen) reward.opened = true;
        }
        return { drop: ritual.treeAt, separation: distance(position, ritual.treeAt), type: 'tree', ritual, near };
    }

    function handleLuckyChest() {
        const dialog = document.querySelector('.rl-wrap');
        if (shown(dialog)) {
            if (shown(dialog.querySelector('.rl-prize.bad'))) {
                pause('幸运宝箱开启失败，等待处理');
                return true;
            }
            const claim = dialog.querySelector('.rl-panel.won .rl-take');
            const claiming = shown(claim);
            const button = claiming ? claim : dialog.querySelector('.rl-go');
            if (shown(button)) {
                pause(claiming ? '正在领取幸运宝箱奖励' : '正在开启幸运宝箱');
                if (!button.disabled && !luckyClicks.has(button)) {
                    luckyClicks.add(button);
                    button.click();
                }
            } else {
                pause('等待幸运宝箱开奖');
            }
            return true;
        }

        const intro = document.querySelector('.rl-npcdlg');
        if (!shown(intro)) return false;
        pause('正在继续幸运宝箱引导');
        const next = intro.querySelector('.panel-foot button');
        if (shown(next) && !next.disabled) next.click();
        return true;
    }

    function carryText(value) {
        return String(value ?? '').normalize('NFKC').normalize('NFD').replace(/\p{Diacritic}/gu, '')
            .replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function carryItem(button, field, index) {
        const { k: key, tip, itemName } = button.dataset;
        if (!/^[es]\d+$/.test(key)) return null;
        const row = Number(key.slice(1));
        const equipment = key.startsWith('e');
        const id = equipment ? Number(field?.items?.[row]) : row;
        const label = (itemName || tip || button.getAttribute('title') || button.getAttribute('aria-label') || key)
            .replace(/\s*[×x]\s*\d+\s*$/iu, '').trim();
        const suffix = label.match(/\s*[(（]([^()（）]+)[)）]\s*$/u);
        const suffixRarity = carryRarities.findIndex(pattern => pattern.test(carryText(suffix?.[1])));
        const name = suffixRarity >= 0 ? label.slice(0, suffix.index).trim() : label;
        const knownRarity = carryRarities.findIndex(pattern => pattern.test(carryText(field?.itemRars?.[row])));
        const rarity = equipment ? Math.max(knownRarity, suffixRarity, Number(button.classList.contains('r'))) : 0;
        const normalized = carryText(name);
        const specialRelic = (id >= 990001 && id < 991000) || /\b(?:relic|reliquia)\b|遗物|遺物|聖物|圣物/u.test(normalized);
        const atlasResource = (id >= 994001 && id < 994200) || (id >= 991001 && id <= 991013)
            || /atlas map|mapa do atlas|\b(?:stele|estela)\b|地图石头|地圖石頭|水晶地[图圖]|石碑/u.test(normalized);
        const petEgg = /\b(?:ovo|egg)\b|寵物蛋|宠物蛋/u.test(normalized);
        let group = 'material';
        if (button.classList.contains('card')) group = 'card';
        else if (specialRelic) group = 'relic';
        else if (equipment && rarity >= 2) group = 'highGear';
        else if (atlasResource) group = 'atlas';
        else if (petEgg) group = 'pet';
        else if (equipment) group = rarity === 1 ? 'rareGear' : 'gear';
        const aliases = [normalized, carryText(label), carryText(button.title), carryText(button.getAttribute('aria-label')),
            carryText(button.querySelector('img[alt]')?.alt)];
        return { key, id, name, aliases, rarity, group, index,
            quantity: Number(button.querySelector('em')?.textContent.match(/\d+/)?.[0]) || 1 };
    }

    function carryRules(result, capacity) {
        const rules = Array.from({ length: capacity - 1 }, () => '');
        let configured = false;
        for (const input of result.querySelectorAll('input:not([type]), input[type="search"], input[type="text"]')) {
            const cue = [input.placeholder, input.getAttribute('aria-label'), input.title, input.name,
                ...Array.from(input.labels ?? [], label => label.textContent)].join(' ').normalize('NFKC');
            const match = cue.match(/第\s*(\d+)\s*[格欄栏]|(?:slot|espa[cç]o)\s*[-_# ]*\s*(\d+)/iu);
            const slot = Number(input.dataset.keepSlot ?? input.dataset.carrySlot ?? match?.[1] ?? match?.[2]);
            if (!Number.isInteger(slot) || slot < 2 || slot > capacity) continue;
            configured = true;
            rules[slot - 2] = carryText(input.dataset.itemId || input.dataset.selectedItemId || input.dataset.itemName || input.value);
        }
        return { rules, configured };
    }

    function carryBagSnapshot(bag, field) {
        const slots = Array.from(bag.querySelectorAll('.bag-slots > .bag-slot'));
        if (slots.length < 2 || !slots[0].classList.contains('saved') || slots.some(slot => slot.classList.contains('lock'))) return null;
        const items = Array.from(bag.querySelectorAll('.bag-list:not(.bag-quest) button.bag-it[data-k]'),
            (button, index) => carryItem(button, field, index)).filter(Boolean);
        const byKey = new Map(items.map(item => [item.key, item]));
        const reservedButton = slots[0].querySelector('button.bag-it[data-k]');
        const reserved = reservedButton?.dataset.k;
        const locked = reservedButton?.classList.contains('sv') === true;
        const selected = slots.slice(1).map(slot => slot.querySelector('button.bag-it[data-k]')?.dataset.k).filter(Boolean);
        // With no star selected, the game displays the last selected item in the first slot.
        if (reserved && !locked) selected.push(reserved);
        if (selected.some(key => !byKey.has(key)) || (reserved && !byKey.has(reserved))) return null;
        return { slots, items, byKey, reserved, locked, selected };
    }

    function planCarry(snapshot, rules, order, fill) {
        const rank = new Map(order.map((group, index) => [group, index]));
        const sorted = snapshot.items.filter(item => item.key !== snapshot.reserved).sort((a, b) =>
            rank.get(a.group) - rank.get(b.group) || b.rarity - a.rarity || b.quantity - a.quantity || a.index - b.index);
        const used = new Set();
        const picks = rules.map((rule, index) => {
            if (!rule) return null;
            const item = sorted.find(candidate => !used.has(candidate.key)
                && (candidate.aliases.includes(rule) || (Number.isInteger(candidate.id) && String(candidate.id) === rule)));
            if (!item) return null;
            used.add(item.key);
            return { slot: index + 2, item, specified: true };
        });
        if (fill) {
            const rest = sorted.filter(item => !used.has(item.key));
            for (let index = 0, next = 0; index < picks.length && next < rest.length; index++) {
                if (!picks[index]) picks[index] = { slot: index + 2, item: rest[next++], specified: false };
            }
        }
        const entries = picks.filter(Boolean);
        const wanted = entries.map(entry => entry.item.key);
        if (snapshot.reserved && !snapshot.locked) wanted.push(snapshot.reserved);
        return { entries, wanted, reserved: snapshot.reserved, locked: snapshot.locked };
    }

    function sameCarryKeys(first, second) {
        return first.length === second.length && first.every((key, index) => key === second[index]);
    }

    function applyCarrySelection(bag, snapshot, wanted) {
        // Keep the longest prefix we can, then append the rest in slot order using the game's own controls.
        let kept = 0;
        const remove = snapshot.selected.filter(key => {
            if (key !== wanted[kept]) return true;
            kept++;
            return false;
        });
        const findButton = key => bag.querySelector(`.bag-list:not(.bag-quest) button.bag-it[data-k="${key}"]`);
        for (const [keys, selected] of [[remove, false], [wanted.slice(kept), true]]) {
            for (const key of keys) {
                const button = findButton(key);
                if (!button || button.disabled || button.classList.contains('sv') || button.classList.contains('lost')) return false;
                if (button.classList.contains('in') !== selected) button.click();
                if (findButton(key)?.classList.contains('in') !== selected) return false;
            }
        }
        return true;
    }

    function showCarryPreview(bag, plan) {
        const text = plan.entries.map(({ slot, item, specified }) =>
            `第${slot}格 ${item.name}（${specified ? '指定命中' : '自动补位'}）`).join('\n');
        let preview = bag.querySelector('.rag-ro-carry-preview');
        if (!preview) {
            preview = document.createElement('div');
            preview.className = 'rag-ro-carry-preview';
            preview.style.cssText = 'margin:6px 0; font-size:12px; line-height:1.45; white-space:pre-line; overflow-wrap:anywhere';
            bag.querySelector('.bag-slots')?.after(preview);
        }
        if (preview.textContent !== text) preview.textContent = text;
    }

    function handleCarryResult(field, now) {
        const result = document.getElementById('result');
        const bag = result?.querySelector('#res-bag');
        if (!shown(result)) {
            carryResult = null;
            return false;
        }
        if (!shown(bag) || field?.pvp) return false;
        const title = carryText(result.querySelector('#res-title')?.textContent);
        if (!/胜利|勝利|\bvitoria\b|\bvictory\b/u.test(title)) return false;
        if (document.body.classList.contains('mobile')) {
            pause('移动端结算请手动带回');
            return true;
        }
        if (carryResult?.result !== result || carryResult?.field !== field) {
            carryResult = { result, field, since: now, signature: null, plan: null, manual: false, failed: false, submitted: false };
        }
        const state = carryResult;
        if (state.manual || state.failed || state.submitted) {
            pause(state.manual ? '带回清单已交给手动操作' : state.failed ? '带回清单未确认，请手动核对' : '已提交带回清单');
            return true;
        }
        if (result.contains(document.activeElement)
            && document.activeElement.matches('input, textarea, select, [contenteditable="true"]')) {
            state.since = now;
            pause('等待保留清单编辑完成');
            return true;
        }
        const snapshot = carryBagSnapshot(bag, field);
        if (!snapshot) {
            pause('暂时无法读取结算栏位，请手动核对');
            return true;
        }
        const { rules, configured } = carryRules(result, snapshot.slots.length);
        if (!settings.carryFill && (!configured || !rules.some(Boolean))) {
            pause('已关闭补位，等待指定要带回的物品');
            return true;
        }
        const signature = JSON.stringify([snapshot.slots.length, rules, settings.carryMode, settings.carryOrder, settings.carryFill,
            snapshot.items.map(item => [item.key, item.quantity, item.name, item.rarity])]);
        if (signature !== state.signature) {
            state.signature = signature;
            state.since = now;
            state.plan = null;
        }
        if (!state.plan && now - state.since < 350) {
            pause('等结算掉落清单稳定');
            return true;
        }
        if (!state.plan) {
            const plan = planCarry(snapshot, rules, settings.carryOrder, settings.carryFill);
            if (!applyCarrySelection(bag, snapshot, plan.wanted)) {
                const current = carryBagSnapshot(bag, field);
                if (current && (!snapshot.locked || (current.locked && current.reserved === snapshot.reserved))) {
                    applyCarrySelection(bag, current, snapshot.selected);
                }
                state.failed = true;
                pause('带回清单未确认，请手动核对');
                return true;
            }
            state.plan = plan;
            state.since = now;
            pause('正在核对带回清单');
            return true;
        }
        const plan = state.plan;
        if (!sameCarryKeys(snapshot.selected, plan.wanted)
            || (plan.locked && (!snapshot.locked || snapshot.reserved !== plan.reserved))) {
            state.failed = true;
            pause('带回清单已变化，请手动核对');
            return true;
        }
        showCarryPreview(bag, plan);
        const count = plan.wanted.length + Number(plan.locked);
        const back = result.querySelector('#res-back');
        if (settings.carryMode === 'return' && count > 0 && now - state.since >= 900 && shown(back) && !back.disabled) {
            state.submitted = true;
            back.click();
            pause(`已提交 ${count} 格带回`);
            return true;
        }
        pause(`已选好 ${count} 格带回`);
        return true;
    }

    function tick(now) {
        if (!connected && now >= probeAt) {
            probeAt = now + 1500;
            void connect();
        }
        if (!enabled) return;
        if (settings.carryMode !== 'off' && handleCarryResult(scene, now)) return;
        if (!settings.walk && !settings.loot && !settings.shrine && settings.treeMinutes === 0) {
            return pause(settings.carryMode === 'off' ? '请选择要启用的功能' : '等待副本结算');
        }
        if (incompatible) return pause('当前游戏版本暂不兼容');
        const field = scene;
        if (settings.loot && field?.roletaBusy && !field.pvp && !field.over && field.hp > 0 && handleLuckyChest()) return;
        if (!shown(document.getElementById('field-hud'))) return pause('等待进入副本');
        if (!field || now - sceneTime > sceneTimeout) return pause('等待副本画面');
        if (field.pvp) return pause('当前为 PvP 对局');
        const treeReward = observeTreeReward(field.ritual);
        if (field.ritual?.shopOpen) return pause('绯红之树贡品兑换');
        const treeDue = settings.treeMinutes > 0 && field.time >= settings.treeMinutes * 60;
        const treeUnavailable = field.ritual?.phase === 'off' || !point(field.ritual?.treeAt);
        if (field.over || field.hp <= 0) {
            if (treeReward && !treeReward.opened) return pause('本局已结束，未打开绯红之树贡品兑换');
            if (treeDue && !['active', 'ending', 'done'].includes(field.ritual?.phase)) {
                return pause(treeUnavailable ? '本局已结束，绯红之树未开放' : '本局已结束，绯红之树未触发');
            }
            return pause('本局已结束');
        }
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
            && (enemy.brain || enemy.rit || distance(position, enemy) < 300));
        const hazards = hazardList(field, enemies);
        const tree = scheduledTree(field, position);
        if (tree?.due && tree.near) triggerTree(tree.ritual, now);
        const rewardTree = rewardTreeTarget(field.ritual, treeReward, position, now);
        if (field.ritual?.shopOpen) return pause('绯红之树贡品兑换');
        const ritual = settings.walk ? activeRitualArea(field) : null;
        const nearbyTree = rewardTree?.near ? rewardTree : tree?.near ? tree : null;
        const waitingArea = settings.walk && nearbyTree ? {
            center: nearbyTree.drop,
            radius: tileSize(field) * 5,
            regroup: nearbyTree.secondsLeft > 0 && nearbyTree.secondsLeft <= 1.6 * Math.max(1, field.fast || 1),
        } : null;
        const target = ritual || nearbyTree ? null : rewardTree ?? tree ?? pickTarget(field, position, now);
        const { direction, urgent, waypoint, holding, avoidingGround } = chooseDirection(
            field, position, target, enemies, hazards, now, ritual ?? waitingArea,
        );
        observeProgress(target, position, waypoint, urgent || holding, now);
        setMovement(direction.keys);
        planner.direction = direction;
        if (avoidingGround) setStatus('正在避开地面伤害');
        else if (urgent) setStatus(settings.walk ? '避开怪物或技能范围' : '附近有危险，等待拾取');
        else if (ritual) setStatus(distance(position, ritual.center) > ritual.radius ? '正在返回仪式圈'
            : ritual.settling ? '等待绯红之树贡品结算' : ritual.regroup ? '仪式中，回圈内侧接下一波' : '仪式中，内圈往返引怪');
        else if (rewardTree) setStatus(rewardTree.near ? '正在打开绯红之树贡品兑换' : '返回绯红之树打开贡品兑换');
        else if (treeReward && !treeReward.opened && field.ritual.phase === 'done') setStatus('贡品兑换未打开，可点树手动重试');
        else if (tree?.near) setStatus(tree.ritual.phase === 'asking' ? '等待绯红之树启动'
            : tree.due ? '正在触发绯红之树' : waitingArea?.regroup ? '靠近树心，等待触发'
            : settings.walk ? '已到树旁，绕行等待设定时间' : '已到树旁，等待设定时间');
        else if (holding) setStatus('正在触发祭坛');
        else if (treeDue && treeUnavailable) setStatus(field.ritual?.phase === 'off' ? '本局绯红之树未开放' : '等待绯红之树生成');
        else if (tree && !waypoint) setStatus(planner.route?.search ? '正在规划前往绯红之树的路线' : '暂未找到通往绯红之树的路线');
        else if (tree && direction === stationary) setStatus('等待安全时机接近绯红之树');
        else if (target) setStatus(!waypoint || direction === stationary ? '等待安全路线'
            : tree && !tree.due ? '提前前往绯红之树' : `正在接近${targetTypes[target.type].label}`);
        else setStatus(settings.walk ? '正在走位'
            : settings.treeMinutes > 0 && !settings.loot && !settings.shrine ? '等待绯红之树' : '等待掉落');
    }

    function safelyTick() {
        const now = performance.now();
        nextTickAt = now + tickInterval;
        try { tick(now); } catch (error) {
            setEnabled(false, '副本读取异常，已停止');
            console.warn('[Ragna Survivors 刷图助手]', error);
        }
    }

    window.setInterval(() => {
        if (performance.now() >= nextTickAt) safelyTick();
    }, tickInterval);
    safelyTick();
})();

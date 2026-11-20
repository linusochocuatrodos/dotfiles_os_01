// ==UserScript==
// @name         TimeTags Omni
// @namespace    https://github.com/local/timetags-omni
// @version      6.1.0
// @description  Marcas de tiempo ultra ligeras para YouTube, Kick y Twitch (VOD-first sin tocar streams en vivo, Kick UUIDv7, clic central en 2.º plano, auto-reanudación en directos->VOD y VODs/YouTube al salir o recargar, archivo a 2 meses e Historial) + Alt+I universal.
// @author       Custom
// @match        *://*/*
// @exclude      https://studio.youtube.com/*
// @exclude      https://music.youtube.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        window.focus
// @connect      kick.com
// @connect      web.kick.com
// @connect      gql.twitch.tv
// @noframes
// @run-at       document-start
// ==/UserScript==
(function () {
    'use strict';

    const STORE_KEY = 'timetags_omni_v1';
    const HISTORY_KEY = 'timetags_omni_history_v1';
    const RESUME_KEY = 'timetags_omni_resume_v1';
    const LEGACY_STORE_KEY = 'timetags_lite_videos_v1';
    const CONFIG_KEY = 'timetags_omni_config_v1';
    const CMD_KEY = 'timetags_xtab_cmd_v1';
    const ACK_KEY = 'timetags_xtab_ack_v1';
    const HUB_CMD_KEY = 'timetags_hub_cmd_v1';
    const HUB_ACK_KEY = 'timetags_hub_ack_v1';
    const HUB_URL = 'https://www.youtube.com/robots.txt#timetags';
    const PROTOCOL_V = 610;
    const TWO_MONTHS_MS = 60 * 24 * 60 * 60 * 1000;
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const RESUME_MAX_ITEMS = 100;
    const RESUME_MAX_AGE_MS = 30 * ONE_DAY_MS;
    const TWITCH_PUBLIC_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
    const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const UUID_ANY_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const MONTHS_ES = [
        'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
        'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
    ];
    const PLATFORM_META = {
        youtube: { label: 'YouTube', color: '#ff4e45' },
        kick: { label: 'Kick', color: '#53fc18' },
        twitch: { label: 'Twitch', color: '#9146ff' }
    };
    const DEFAULT_CONFIG = {
        shortcuts: true,
        includeUrlOnCopy: false,
        ytFloating: false,
        collapsed: false,
        autoResume: true,
        lastArchiveTs: 0
    };
    const TAB_INSTANCE_ID = Math.random().toString(36).slice(2, 10);

    function getPlatformName() {
        const host = location.hostname.toLowerCase();
        if (host === 'www.youtube.com' || host.endsWith('.youtube.com')) return 'youtube';
        if (host === 'kick.com' || host.endsWith('.kick.com')) return 'kick';
        if (host === 'www.twitch.tv' || host === 'twitch.tv' || host.endsWith('.twitch.tv')) return 'twitch';
        return null;
    }

    const SITE_PLATFORM = getPlatformName();
    const IS_TIMETAGS_SITE = Boolean(SITE_PLATFORM);
    const IS_HUB_PAGE = location.hostname === 'www.youtube.com' &&
        location.pathname === '/robots.txt' &&
        location.hash.startsWith('#timetags');

    let config = null;
    let storeCache = null;
    let saveTimer = null;
    let storeDirty = false;
    let isPanelOpen = false;
    let activeTab = 'mine';
    let selectedTagId = null;
    let currentMedia = null;
    let jumpCssInjected = false;
    let panelCssInjected = false;
    let hadIncomingSeekHash = false;
    let lastResumedAttemptKey = null;
    let lastResumeWriteSig = '';
    let lastResumeWriteTs = 0;

    const liveOffsets = new Map();
    const liveMetaCache = new Map();
    const liveMetaInFlight = new Map();
    const vodMetaCache = new Map();
    const kickChannelIdCache = new Map();
    const fallbackSessionState = new Map();
    const offlineLiveChannels = new Set();
    const offlineCheckQueued = new Set();

    let momentsExpandedChannel = undefined;
    const momentsExpandedMonths = new Set();
    let commentTagsCache = [];
    let commentsScannedForKey = null;

    let rootEl = null;
    let videoIdBadgeEl = null;
    let tabMineBtn = null;
    let tabCommentsBtn = null;
    let tabMomentsBtn = null;
    let tabRefreshBtn = null;
    let bodyListEl = null;
    let bulkBoxWrap = null;
    let bulkTextarea = null;
    let settingsWrap = null;
    let floatBtnEl = null;
    let floatingChkEl = null;
    let toastEl = null;
    let toastTimer = null;
    let miniToastEl = null;
    let miniToastTimer = null;
    let jumpOverlayEl = null;
    let jumpInputEl = null;
    let jumpClockEl = null;
    let jumpPreviewEl = null;
    let jumpClockTimer = null;
    let attachedVideo = null;
    let lastTimeCheck = 0;
    let lastPlayingRowId = null;
    let rightAltHeld = false;
    let pendingAckResolve = null;
    let pendingAckReqId = null;
    let pendingHubAckResolve = null;
    let pendingHubAckReqId = null;

    function earlyEscapeHandler(e) {
        const isEsc = e.key === 'Escape' || e.key === 'Esc' || e.keyCode === 27;
        if (!isEsc || !isJumpModalOpen()) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeJumpModal();
    }
    window.addEventListener('keydown', earlyEscapeHandler, true);
    window.addEventListener('keyup', earlyEscapeHandler, true);

    function makeId() {
        return Math.random().toString(36).slice(2, 10);
    }
    function pad2(n) {
        return String(n).padStart(2, '0');
    }
    function formatTime(totalSeconds) {
        const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
    }
    function formatShortDate(day, month) {
        const mShort = (MONTHS_ES[(month || 1) - 1] || '').slice(0, 3).toLowerCase();
        return `${day || 1} ${mShort}`;
    }
    function formatDaySlashMonth(ts, fallbackDay, fallbackMonth) {
        if (ts) {
            const d = new Date(ts);
            if (!Number.isNaN(d.getTime())) return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
        }
        return `${pad2(fallbackDay || 1)}/${pad2(fallbackMonth || 1)}`;
    }
    function formatHourMin(ts) {
        if (!ts) return '--:--';
        const d = new Date(ts);
        return Number.isNaN(d.getTime()) ? '--:--' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    function formatDayAndHourMin(tag, video) {
        const ts = tag.createdAt || video?.updatedAt || 0;
        if (ts) {
            const d = new Date(ts);
            if (!Number.isNaN(d.getTime())) return `${pad2(d.getDate())} · ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        }
        return `${pad2(video?.day || 1)} · --:--`;
    }
    function parseApiUtcDate(str) {
        if (!str) return null;
        let s = String(str).trim();
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T') + 'Z';
        const ms = Date.parse(s);
        return Number.isFinite(ms) ? ms : null;
    }
    function getDateTag() {
        const d = new Date();
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }
    function sanitizeKey(str) {
        return String(str || 'general').trim().toLowerCase().replace(/[^a-z0-9_@.-]/g, '_').slice(0, 60) || 'general';
    }
    function setBounded(map, key, value, max = 24) {
        if (map.has(key)) map.delete(key);
        else if (map.size >= max) map.delete(map.keys().next().value);
        map.set(key, value);
    }
    function uuidV7TimestampMs(uuid) {
        if (!uuid || !UUID_V7_RE.test(uuid)) return null;
        const ms = parseInt(uuid.slice(0, 8) + uuid.slice(9, 13), 16);
        return Number.isFinite(ms) ? ms : null;
    }
    function el(tag, attrs = {}, children = []) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else if (k === 'textContent') node.textContent = v;
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
            else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
        }
        for (const child of children) {
            if (child !== null && child !== undefined) {
                node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
            }
        }
        return node;
    }
    function svgIcon(pathD, color = 'currentColor', size = 16) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.setAttribute('fill', color);
        svg.style.pointerEvents = 'none';
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', pathD);
        svg.appendChild(path);
        return svg;
    }
    function copyText(text) {
        try {
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(text, 'text');
                return true;
            }
        } catch { }
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text).catch(() => { });
            return true;
        }
        return false;
    }
    function getConfig() {
        if (config) return config;
        try {
            const saved = GM_getValue(CONFIG_KEY, null);
            config = saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : { ...DEFAULT_CONFIG };
        } catch {
            config = { ...DEFAULT_CONFIG };
        }
        return config;
    }
    function saveConfig() {
        GM_setValue(CONFIG_KEY, getConfig());
    }
    function normalizeStore(raw) {
        return (!raw || typeof raw !== 'object' || !raw.platforms || typeof raw.platforms !== 'object')
            ? { platforms: {} }
            : raw;
    }
    function loadAndMigrateStore() {
        let data = { platforms: {} };
        try {
            const saved = GM_getValue(STORE_KEY, null);
            if (saved && typeof saved === 'object' && saved.platforms) {
                data = saved;
            } else {
                const legacy = GM_getValue(LEGACY_STORE_KEY, null);
                if (legacy && typeof legacy === 'object') {
                    const now = new Date();
                    for (const [vid, list] of Object.entries(legacy)) {
                        if (!Array.isArray(list) || !list.length) continue;
                        ensurePlatformChannel(data, 'youtube', 'youtube_legacy', 'YouTube (Guardados)');
                        data.platforms.youtube.channels.youtube_legacy.videos[`yt:${vid}`] = {
                            title: `Video (${vid})`,
                            url: `https://www.youtube.com/watch?v=${vid}`,
                            isLive: false,
                            year: now.getFullYear(),
                            month: now.getMonth() + 1,
                            day: now.getDate(),
                            updatedAt: Date.now(),
                            tags: list.map(t => ({
                                id: t.id || makeId(),
                                time: Math.max(0, Math.floor(Number(t.time) || 0)),
                                text: String(t.text || ''),
                                createdAt: t.createdAt || Date.now()
                            }))
                        };
                    }
                    if (Object.keys(data.platforms).length > 0) GM_setValue(STORE_KEY, data);
                }
            }
        } catch {
            data = { platforms: {} };
        }
        return normalizeStore(data);
    }
    function getStore() {
        if (!storeCache) {
            storeCache = loadAndMigrateStore();
            const cfg = getConfig();
            if (Date.now() - (cfg.lastArchiveTs || 0) >= ONE_DAY_MS) {
                archiveExpiredMoments();
                cfg.lastArchiveTs = Date.now();
                saveConfig();
            }
        }
        return storeCache;
    }
    function flushStore(immediate = false) {
        if (!storeCache) return;
        if (immediate) {
            clearTimeout(saveTimer);
            saveTimer = null;
            storeDirty = false;
            GM_setValue(STORE_KEY, storeCache);
            return;
        }
        storeDirty = true;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            storeDirty = false;
            GM_setValue(STORE_KEY, storeCache);
        }, 250);
    }
    function ensurePlatformChannel(store, platformKey, channelKey, channelName) {
        if (!store.platforms[platformKey]) store.platforms[platformKey] = { channels: {} };
        const channels = store.platforms[platformKey].channels;
        if (!channels[channelKey]) {
            channels[channelKey] = { name: channelName || channelKey, videos: {} };
        } else if (channelName && channelName !== channelKey) {
            channels[channelKey].name = channelName;
        }
    }
    function isPlatformExpirable(platformKey) {
        return platformKey === 'kick' || platformKey === 'twitch';
    }
    function getTagTimestampMs(tag, videoObj) {
        if (tag && Number.isFinite(tag.createdAt) && tag.createdAt > 0) return tag.createdAt;
        if (videoObj && Number.isFinite(videoObj.updatedAt) && videoObj.updatedAt > 0) return videoObj.updatedAt;
        if (videoObj && videoObj.year) return new Date(videoObj.year, (videoObj.month || 1) - 1, videoObj.day || 1).getTime();
        return Date.now();
    }
    function archiveExpiredMoments() {
        const store = storeCache || loadAndMigrateStore();
        storeCache = store;
        const now = Date.now();
        const expiredBatch = [];
        for (const [pKey, pObj] of Object.entries(store.platforms || {})) {
            if (!isPlatformExpirable(pKey)) continue;
            for (const [cKey, cObj] of Object.entries(pObj.channels || {})) {
                for (const [vKey, vObj] of Object.entries(cObj.videos || {})) {
                    const tags = Array.isArray(vObj.tags) ? vObj.tags : [];
                    if (!tags.length) continue;
                    const keep = [];
                    const expired = [];
                    for (const t of tags) {
                        if ((now - getTagTimestampMs(t, vObj)) >= TWO_MONTHS_MS) expired.push(t);
                        else keep.push(t);
                    }
                    if (expired.length > 0) {
                        expiredBatch.push({
                            platformKey: pKey,
                            channelKey: cKey,
                            channelName: cObj.name || cKey,
                            videoKey: vKey,
                            videoMeta: vObj,
                            tags: expired
                        });
                        vObj.tags = keep;
                        if (keep.length === 0) delete cObj.videos[vKey];
                    }
                }
                if (Object.keys(cObj.videos || {}).length === 0) delete pObj.channels[cKey];
            }
            if (Object.keys(pObj.channels || {}).length === 0) delete store.platforms[pKey];
        }
        if (!expiredBatch.length) return false;
        let historyStore = normalizeStore(GM_getValue(HISTORY_KEY, null));
        for (const item of expiredBatch) {
            ensurePlatformChannel(historyStore, item.platformKey, item.channelKey, item.channelName);
            const hChan = historyStore.platforms[item.platformKey].channels[item.channelKey];
            const prev = hChan.videos[item.videoKey];
            const existingTags = prev?.tags || [];
            const seen = new Set(existingTags.map(t => `${t.id}|${t.time}`));
            const mergedTags = [...existingTags];
            for (const t of item.tags) {
                const sig = `${t.id}|${t.time}`;
                if (!seen.has(sig)) {
                    seen.add(sig);
                    mergedTags.push(t);
                }
            }
            mergedTags.sort((a, b) => a.time - b.time);
            hChan.videos[item.videoKey] = { ...item.videoMeta, tags: mergedTags };
        }
        GM_setValue(HISTORY_KEY, historyStore);
        historyStore = null;
        flushStore(true);
        return true;
    }

    // ── Auto-Reanudación (Resume) ultra ligera, sin cache permanente en RAM ──
    function pruneAndSaveResumeMap(map) {
        const now = Date.now();
        const entries = Object.entries(map).filter(([, v]) =>
            v && typeof v === 'object' && Number.isFinite(v.s) && (now - (v.u || 0)) < RESUME_MAX_AGE_MS
        );
        if (entries.length > RESUME_MAX_ITEMS) {
            entries.sort((a, b) => (b[1].u || 0) - (a[1].u || 0));
            entries.length = RESUME_MAX_ITEMS;
        }
        GM_setValue(RESUME_KEY, Object.fromEntries(entries));
    }
    function readResumeMap() {
        try {
            const raw = GM_getValue(RESUME_KEY, null);
            return raw && typeof raw === 'object' ? { ...raw } : {};
        } catch {
            return {};
        }
    }
    function saveCurrentResumeProgress() {
        if (!IS_TIMETAGS_SITE || IS_HUB_PAGE || !getConfig().autoResume) return;
        const media = detectMediaContext();
        if (!media || media.key.includes(':clip:')) return;
        if (media.platform === 'youtube' && location.pathname.startsWith('/shorts/')) return;
        if (media.platform === 'youtube' && document.querySelector('#movie_player.ad-showing')) return;

        const video = getActiveVideo(media.platform);
        const now = Date.now();

        if (media.isLive) {
            if ((media.platform === 'kick' || media.platform === 'twitch') &&
                !media.liveStreamId && !media.streamStartMs && !media.liveVodMeta) {
                return;
            }
            const sec = captureMarkSeconds(media);
            if (sec < 15) return;
            const entryKey = media.liveVodMeta?.key || media.key;
            const sig = `${entryKey}|${sec}`;
            if (sig === lastResumeWriteSig && (now - lastResumeWriteTs) < 1500) return;
            lastResumeWriteSig = sig;
            lastResumeWriteTs = now;

            const map = readResumeMap();
            map[entryKey] = {
                s: sec,
                p: media.platform,
                c: media.channelKey,
                ls: media.liveStreamId || undefined,
                st: media.streamStartMs || undefined,
                live: media.liveVodMeta?.key ? 0 : 1,
                u: now
            };
            if (media.liveVodMeta?.key && map[media.key]) delete map[media.key];
            pruneAndSaveResumeMap(map);
            return;
        }

        if (!video || !Number.isFinite(video.duration) || video.duration < 60) return;
        const sec = Math.floor(video.currentTime);
        const dur = Math.floor(video.duration);
        if (sec < 15) return;

        const sig = `${media.key}|${sec}`;
        if (sig === lastResumeWriteSig && (now - lastResumeWriteTs) < 1500) return;
        lastResumeWriteSig = sig;
        lastResumeWriteTs = now;

        const map = readResumeMap();
        if (dur - sec <= 15 && sec > 45) {
            if (!map[media.key]) return;
            delete map[media.key];
        } else {
            map[media.key] = { s: sec, d: dur, p: media.platform, c: media.channelKey, u: now };
        }
        pruneAndSaveResumeMap(map);
    }
    async function resolveResumeTargetForMedia(media) {
        let map = readResumeMap();
        if (map[media.key]) {
            return { sec: map[media.key].s, matchedKey: media.key, fromLive: Boolean(map[media.key].live) };
        }
        if ((media.platform === 'kick' || media.platform === 'twitch') && media.vodId) {
            const liveEntries = Object.entries(map).filter(([, v]) => v && v.live && v.p === media.platform);
            if (!liveEntries.length) return null;
            const vodMeta = media.platform === 'kick'
                ? await fetchKickVodMeta(media.vodId)
                : await fetchTwitchVodMeta(media.vodId);
            if (!vodMeta) return null;
            const targetChan = vodMeta.channelSlug ? sanitizeKey(vodMeta.channelSlug) : media.channelKey;
            const match = liveEntries.find(([, v]) => {
                if (v.c !== targetChan && v.c !== media.channelKey) return false;
                if (vodMeta.streamId && v.ls && String(v.ls) === String(vodMeta.streamId)) return true;
                if (vodMeta.startMs && v.st && Math.abs(v.st - vodMeta.startMs) <= 6 * 60 * 1000) return true;
                return false;
            });
            if (match) {
                const [oldKey, oldVal] = match;
                delete map[oldKey];
                map[media.key] = { s: oldVal.s, p: media.platform, c: targetChan, u: Date.now() };
                pruneAndSaveResumeMap(map);
                return { sec: oldVal.s, matchedKey: media.key, fromLive: true };
            }
        }
        return null;
    }
    async function tryAutoResume(media) {
        if (!IS_TIMETAGS_SITE || IS_HUB_PAGE || !getConfig().autoResume) return;
        if (!media || media.isLive || media.key.includes(':clip:')) return;
        if (media.platform === 'youtube' && location.pathname.startsWith('/shorts/')) return;
        if (hadIncomingSeekHash || /#tt_seek=\d+/.test(location.hash)) return;
        if (lastResumedAttemptKey === media.key) return;
        lastResumedAttemptKey = media.key;

        const hasUrlTime = /[?&]t=\d+/i.test(location.search);
        const navType = performance.getEntriesByType?.('navigation')?.[0]?.type;
        const isReload = navType === 'reload';
        if (hasUrlTime && !isReload) return;

        const info = await resolveResumeTargetForMedia(media);
        if (!info || info.sec < 15) return;

        const targetSec = info.sec;
        let attempts = 0;
        const tryApply = () => {
            attempts++;
            if (hadIncomingSeekHash) return;
            const cur = detectMediaContext();
            if (!cur || cur.key !== media.key || cur.isLive) return;
            const video = getActiveVideo(cur.platform);
            const state = getVideoPlaybackState(video);
            if (state.available && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration >= 60) {
                if (video.currentTime >= 5 && !isReload && cur.platform === 'youtube') return;
                if (video.currentTime >= 10 && Math.abs(video.currentTime - targetSec) <= 8) return;
                if (targetSec >= video.duration - 10) return;
                const res = seekToVod(targetSec);
                if (res.ok) {
                    showMiniToast(`▶ Reanudado en ${formatTime(targetSec)}`);
                    setTimeout(() => {
                        const v2 = getActiveVideo(cur.platform);
                        if (v2 && !hadIncomingSeekHash && detectMediaContext()?.key === media.key && v2.currentTime < 5 && targetSec > 10) {
                            seekToVod(targetSec);
                        }
                    }, 550);
                }
                return;
            }
            if (attempts < 28) setTimeout(tryApply, 350);
        };
        setTimeout(tryApply, 450);
    }

    function findVideoEntryInStore(targetStore, videoKey, liveStreamId = null) {
        if (!targetStore || (!videoKey && !liveStreamId)) return null;
        for (const [pKey, pObj] of Object.entries(targetStore.platforms || {})) {
            for (const [cKey, cObj] of Object.entries(pObj.channels || {})) {
                const videos = cObj.videos || {};
                if (videoKey && videos[videoKey]) {
                    return { platformKey: pKey, channelKey: cKey, channel: cObj, videoKey, video: videos[videoKey] };
                }
                for (const [vKey, vObj] of Object.entries(videos)) {
                    if (videoKey && (
                        vObj.vodKey === videoKey ||
                        vObj.liveKey === videoKey ||
                        (Array.isArray(vObj.liveKeys) && vObj.liveKeys.includes(videoKey))
                    )) {
                        return { platformKey: pKey, channelKey: cKey, channel: cObj, videoKey: vKey, video: vObj };
                    }
                    if (liveStreamId && (
                        vObj.liveStreamId === String(liveStreamId) ||
                        (Array.isArray(vObj.liveStreamIds) && vObj.liveStreamIds.includes(String(liveStreamId)))
                    )) {
                        return { platformKey: pKey, channelKey: cKey, channel: cObj, videoKey: vKey, video: vObj };
                    }
                }
            }
        }
        return null;
    }
    function findVideoEntry(videoKey, liveStreamId = null) {
        return findVideoEntryInStore(getStore(), videoKey, liveStreamId);
    }
    function getCurrentTags() {
        if (!currentMedia) return [];
        const found = findVideoEntry(currentMedia.key, currentMedia.liveStreamId);
        return found && Array.isArray(found.video.tags) ? found.video.tags : [];
    }
    function deleteVideoByKey(platformKey, channelKey, videoKey) {
        const store = getStore();
        const ch = store.platforms?.[platformKey]?.channels?.[channelKey];
        if (!ch || !ch.videos?.[videoKey]) return;
        delete ch.videos[videoKey];
        if (Object.keys(ch.videos).length === 0) {
            delete store.platforms[platformKey].channels[channelKey];
            if (Object.keys(store.platforms[platformKey].channels).length === 0) delete store.platforms[platformKey];
        }
        flushStore(true);
    }
    function reconcileTemporaryLiveEntry(media) {
        if (!media || !media.isLive || !media.liveStreamId) return false;
        if (media.platform !== 'kick' && media.platform !== 'twitch') return false;
        const store = getStore();
        const ch = store.platforms?.[media.platform]?.channels?.[media.channelKey];
        if (!ch || !ch.videos) return false;
        const prefix = `${media.platform}:live:${media.channelKey}:${getDateTag()}`;
        const candidates = Object.entries(ch.videos).filter(([vKey, vObj]) =>
            vKey.startsWith(prefix) &&
            vKey !== media.key &&
            !vObj.liveStreamId &&
            !vObj.vodKey &&
            Array.isArray(vObj.tags) &&
            vObj.tags.length > 0
        );
        if (!candidates.length) return false;
        let changed = false;
        const targetKey = media.key;
        const existingTarget = findVideoEntry(targetKey, media.liveStreamId);
        const dstKey = existingTarget ? existingTarget.videoKey : targetKey;
        const dstVideo = existingTarget ? existingTarget.video : null;
        for (const [tempKey, tempObj] of candidates) {
            const base = dstVideo || ch.videos[dstKey];
            if (!base) {
                ch.videos[dstKey] = {
                    ...tempObj,
                    liveKey: targetKey,
                    liveKeys: Array.from(new Set([...(tempObj.liveKeys || []), tempKey, targetKey])),
                    liveStreamId: String(media.liveStreamId),
                    liveStreamIds: [String(media.liveStreamId)],
                    streamStartMs: media.streamStartMs || tempObj.streamStartMs || null,
                    title: media.title || tempObj.title
                };
            } else {
                const seen = new Set((base.tags || []).map(t => `${t.id}|${t.time}`));
                for (const t of tempObj.tags) {
                    const sig = `${t.id}|${t.time}`;
                    if (!seen.has(sig)) {
                        seen.add(sig);
                        base.tags.push(t);
                    }
                }
                base.tags.sort((a, b) => a.time - b.time);
                base.liveKeys = Array.from(new Set([...(base.liveKeys || []), ...(tempObj.liveKeys || []), tempKey, targetKey]));
                base.liveStreamId = base.liveStreamId || String(media.liveStreamId);
                base.liveStreamIds = Array.from(new Set([...(base.liveStreamIds || []), String(media.liveStreamId)]));
                if (!base.streamStartMs && media.streamStartMs) base.streamStartMs = media.streamStartMs;
            }
            delete ch.videos[tempKey];
            changed = true;
        }
        if (media.liveVodMeta && ch.videos[dstKey] && !ch.videos[dstKey].vodKey) {
            linkLiveEntryToVod(media.platform, media.channelKey, dstKey, media.liveVodMeta);
        } else if (changed) {
            flushStore(true);
        }
        return changed;
    }
    function saveTagsForMedia(media, tags, immediate = true) {
        if (!media || !media.key) return;
        const store = getStore();
        const nowMs = Date.now();
        const cleaned = tags
            .map(t => ({
                id: t.id || makeId(),
                time: Math.max(0, Math.floor(Number(t.time) || 0)),
                text: String(t.text || ''),
                createdAt: Number.isFinite(t.createdAt) ? t.createdAt : nowMs
            }))
            .sort((a, b) => a.time - b.time);

        const existing = findVideoEntry(media.key, media.liveStreamId);
        if (cleaned.length === 0) {
            if (existing) deleteVideoByKey(existing.platformKey, existing.channelKey, existing.videoKey);
            return;
        }
        const isGenericPrevChannel = existing && (
            (existing.channelKey === 'youtube_legacy' && media.channelKey !== 'youtube_legacy') ||
            (existing.channelKey === 'twitch_vod' && media.channelKey !== 'twitch_vod')
        );
        if (isGenericPrevChannel) {
            delete existing.channel.videos[existing.videoKey];
            if (Object.keys(existing.channel.videos).length === 0) {
                delete store.platforms[existing.platformKey].channels[existing.channelKey];
            }
        }
        const targetPlatform = existing?.platformKey || media.platform;
        const targetChannelKey = (existing && !isGenericPrevChannel) ? existing.channelKey : media.channelKey;
        ensurePlatformChannel(store, targetPlatform, targetChannelKey, media.channelName);
        const targetChannel = store.platforms[targetPlatform].channels[targetChannelKey];
        const targetVideoKey = (existing && !isGenericPrevChannel) ? existing.videoKey : media.key;
        const prevVideo = targetChannel.videos[targetVideoKey];
        const now = new Date();

        const liveKeysSet = new Set(prevVideo?.liveKeys || []);
        if (prevVideo?.liveKey) liveKeysSet.add(prevVideo.liveKey);
        if (media.isLive) liveKeysSet.add(media.key);

        const liveIdsSet = new Set(prevVideo?.liveStreamIds || []);
        if (prevVideo?.liveStreamId) liveIdsSet.add(String(prevVideo.liveStreamId));
        if (media.liveStreamId) liveIdsSet.add(String(media.liveStreamId));

        const stillUnlinkedLive = prevVideo ? Boolean(prevVideo.isLive && !prevVideo.vodKey) : Boolean(media.isLive);
        const savedVodKey = prevVideo?.vodKey || (!media.isLive ? media.key : null);
        const savedUrl = savedVodKey ? (prevVideo?.url || media.url) : (media.url || prevVideo?.url);

        targetChannel.videos[targetVideoKey] = {
            title: (prevVideo?.title && !/^VOD \d+$/i.test(prevVideo.title))
                ? prevVideo.title
                : (media.title || prevVideo?.title || media.shortId),
            url: savedUrl,
            vodArchiveUrl: media.vodArchiveUrl || prevVideo?.vodArchiveUrl || null,
            vodKey: savedVodKey,
            liveKey: prevVideo?.liveKey || (media.isLive ? media.key : null),
            liveKeys: liveKeysSet.size ? Array.from(liveKeysSet) : undefined,
            liveStreamId: prevVideo?.liveStreamId || media.liveStreamId || null,
            liveStreamIds: liveIdsSet.size ? Array.from(liveIdsSet) : undefined,
            streamStartMs: prevVideo?.streamStartMs || media.streamStartMs || null,
            firstTagAt: prevVideo?.firstTagAt || cleaned[0]?.createdAt || nowMs,
            isLive: stillUnlinkedLive,
            wasLive: Boolean(prevVideo?.wasLive || prevVideo?.isLive || media.isLive),
            year: prevVideo?.year || now.getFullYear(),
            month: prevVideo?.month || (now.getMonth() + 1),
            day: prevVideo?.day || now.getDate(),
            updatedAt: nowMs,
            tags: cleaned
        };

        if (media.isLive && media.liveVodMeta && !targetChannel.videos[targetVideoKey].vodKey) {
            linkLiveEntryToVod(targetPlatform, targetChannelKey, targetVideoKey, media.liveVodMeta);
            return;
        }
        flushStore(immediate);
    }
    function httpGetJsonDetailed(url, options = {}) {
        try {
            const parsed = new URL(url, location.href);
            if (parsed.origin === location.origin && !options.forceGm) {
                return fetch(url, {
                    method: options.method || 'GET',
                    headers: options.headers || {},
                    body: options.body || undefined,
                    credentials: 'same-origin'
                }).then(async (r) => {
                    if (!r.ok) return { ok: false, status: r.status, data: null };
                    try { return { ok: true, status: r.status, data: await r.json() }; }
                    catch { return { ok: false, status: r.status, data: null }; }
                }).catch(() => ({ ok: false, status: 0, data: null }));
            }
        } catch { }
        return new Promise(resolve => {
            try {
                GM_xmlhttpRequest({
                    method: options.method || 'GET',
                    url,
                    headers: options.headers || {},
                    data: options.body || undefined,
                    timeout: options.timeout || 7000,
                    onload: (res) => {
                        if (res.status >= 200 && res.status < 300) {
                            try { resolve({ ok: true, status: res.status, data: JSON.parse(res.responseText) }); }
                            catch { resolve({ ok: false, status: res.status, data: null }); }
                        } else {
                            resolve({ ok: false, status: res.status, data: null });
                        }
                    },
                    onerror: () => resolve({ ok: false, status: 0, data: null }),
                    ontimeout: () => resolve({ ok: false, status: 0, data: null })
                });
            } catch {
                resolve({ ok: false, status: 0, data: null });
            }
        });
    }
    async function httpGetJson(url, options = {}) {
        const res = await httpGetJsonDetailed(url, options);
        return res.ok ? res.data : null;
    }

    function linkLiveEntryToVodInStore(targetStore, platformKey, channelKey, liveVideoKey, vodMeta, persistFn) {
        const ch = targetStore.platforms?.[platformKey]?.channels?.[channelKey];
        if (!ch || !ch.videos?.[liveVideoKey]) return false;
        const liveEntry = ch.videos[liveVideoKey];
        const vodKey = vodMeta.key;
        const existingVod = ch.videos[vodKey];
        const mergedTags = [...(existingVod?.tags || [])];
        const seen = new Set(mergedTags.map(t => `${t.time}|${t.text}`));
        for (const t of liveEntry.tags || []) {
            const sig = `${t.time}|${t.text}`;
            if (!seen.has(sig)) {
                seen.add(sig);
                mergedTags.push({
                    id: t.id || makeId(),
                    time: t.time,
                    text: t.text,
                    createdAt: t.createdAt || liveEntry.updatedAt || Date.now()
                });
            }
        }
        mergedTags.sort((a, b) => a.time - b.time);
        const liveKeys = new Set([...(existingVod?.liveKeys || []), ...(liveEntry.liveKeys || []), liveVideoKey]);
        if (liveEntry.liveKey) liveKeys.add(liveEntry.liveKey);
        const liveIds = new Set([...(existingVod?.liveStreamIds || []), ...(liveEntry.liveStreamIds || [])]);
        if (liveEntry.liveStreamId) liveIds.add(String(liveEntry.liveStreamId));
        if (vodMeta.liveStreamId) liveIds.add(String(vodMeta.liveStreamId));

        ch.videos[vodKey] = {
            title: vodMeta.title || liveEntry.title || existingVod?.title || vodKey,
            url: vodMeta.url,
            vodArchiveUrl: liveEntry.vodArchiveUrl || existingVod?.vodArchiveUrl || null,
            vodKey,
            liveKey: liveEntry.liveKey || liveVideoKey,
            liveKeys: Array.from(liveKeys),
            liveStreamId: liveEntry.liveStreamId || vodMeta.liveStreamId || null,
            liveStreamIds: liveIds.size ? Array.from(liveIds) : undefined,
            streamStartMs: liveEntry.streamStartMs || vodMeta.streamStartMs || null,
            firstTagAt: liveEntry.firstTagAt || existingVod?.firstTagAt || mergedTags[0]?.createdAt || Date.now(),
            isLive: false,
            wasLive: true,
            year: vodMeta.year || liveEntry.year || new Date().getFullYear(),
            month: vodMeta.month || liveEntry.month || (new Date().getMonth() + 1),
            day: vodMeta.day || liveEntry.day || new Date().getDate(),
            updatedAt: Math.max(liveEntry.updatedAt || 0, existingVod?.updatedAt || 0, Date.now()),
            tags: mergedTags
        };
        if (liveVideoKey !== vodKey) delete ch.videos[liveVideoKey];
        persistFn();
        return true;
    }
    function linkLiveEntryToVod(platformKey, channelKey, liveVideoKey, vodMeta) {
        return linkLiveEntryToVodInStore(getStore(), platformKey, channelKey, liveVideoKey, vodMeta, () => flushStore(true));
    }
    function findUnlinkedLiveForChannel(platformKey, channelKey, excludeKey) {
        if (platformKey !== 'kick' && platformKey !== 'twitch') return [];
        const ch = getStore().platforms?.[platformKey]?.channels?.[channelKey];
        if (!ch || !ch.videos) return [];
        const matches = [];
        for (const [vKey, vObj] of Object.entries(ch.videos)) {
            if (vObj.isLive && !vObj.vodKey && vObj.tags && vObj.tags.length > 0 && vKey !== excludeKey) {
                matches.push({ key: vKey, ...vObj });
            }
        }
        return matches.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    function matchVodStartWithLive(vodStart, liveObj) {
        if (!vodStart) return false;
        if (liveObj.streamStartMs) return Math.abs(liveObj.streamStartMs - vodStart) <= 6 * 60 * 1000;
        const refTs = liveObj.firstTagAt || liveObj.tags?.[0]?.createdAt || liveObj.updatedAt;
        if (!refTs) return false;
        return vodStart <= refTs + 2 * 60 * 1000 && (refTs - vodStart) <= 18 * 60 * 60 * 1000;
    }

    async function getKickChannelId(slug) {
        const clean = String(slug || '').toLowerCase();
        if (!clean) return null;
        if (kickChannelIdCache.has(clean)) return kickChannelIdCache.get(clean);
        let res = await httpGetJsonDetailed(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, { forceGm: true });
        if (!res.ok) res = await httpGetJsonDetailed(`https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`, { forceGm: true });
        const id = res.ok && res.data?.id ? Number(res.data.id) : null;
        if (id) setBounded(kickChannelIdCache, clean, id, 30);
        return id;
    }
    async function fetchKickWebVideos(channelId) {
        if (!channelId) return null;
        const res = await httpGetJsonDetailed(`https://web.kick.com/api/v1/channels/${channelId}/videos`, { forceGm: true });
        if (!res.ok || !res.data) return null;
        return Array.isArray(res.data) ? res.data : (Array.isArray(res.data.data) ? res.data.data : null);
    }
    async function resolveKickLegacyUuidToV7(uuid, slug, liveObj = null, channelId = null) {
        if (!uuid) return { uuid: null, notFound: true };
        if (UUID_V7_RE.test(uuid)) return { uuid, verified: true };

        const v1 = await httpGetJsonDetailed(`https://kick.com/api/v1/video/${encodeURIComponent(uuid)}`, { forceGm: true });
        if (v1.ok && v1.data) {
            const v7 = v1.data.livestream?.vod_id || v1.data.vod_id;
            if (v7 && UUID_V7_RE.test(v7)) {
                return {
                    uuid: v7,
                    verified: true,
                    title: (v1.data.livestream?.session_title || v1.data.session_title || '').trim(),
                    streamStartMs: parseApiUtcDate(v1.data.livestream?.start_time || v1.data.created_at)
                };
            }
            if (v1.data.source && !v1.data.deleted_at) return { uuid, verified: true };
        }

        const chId = channelId || await getKickChannelId(slug);
        const webList = await fetchKickWebVideos(chId);
        if (Array.isArray(webList) && webList.length) {
            const matched = webList.find(item => {
                if (!item || item.deleted_at || item.is_pruned) return false;
                if (item.legacy_id === uuid || item.video_uuid === uuid) return true;
                const lsId = item.livestream_id || item.livestream?.id;
                if (liveObj?.liveStreamId && lsId && String(lsId) === String(liveObj.liveStreamId)) return true;
                const vs = parseApiUtcDate(item.start_time || item.created_at) || uuidV7TimestampMs(item.id);
                return liveObj ? matchVodStartWithLive(vs, liveObj) : false;
            });
            if (matched?.id && UUID_V7_RE.test(matched.id)) {
                return {
                    uuid: matched.id,
                    verified: true,
                    title: (matched.title || matched.session_title || '').trim(),
                    streamStartMs: parseApiUtcDate(matched.start_time || matched.created_at) || uuidV7TimestampMs(matched.id)
                };
            }
        }
        return { uuid: null, notFound: true };
    }
    async function fetchChannelVodMatch(platformKey, slug, liveObj) {
        if (platformKey === 'kick') {
            const channelId = await getKickChannelId(slug);
            const webList = await fetchKickWebVideos(channelId);
            if (Array.isArray(webList) && webList.length) {
                const matchWeb = webList.find(item => {
                    if (!item || item.deleted_at || item.is_pruned) return false;
                    const lsId = item.livestream_id || item.livestream?.id;
                    if (liveObj.liveStreamId && lsId && String(lsId) === String(liveObj.liveStreamId)) return true;
                    const vs = parseApiUtcDate(item.start_time || item.created_at) || uuidV7TimestampMs(item.id);
                    return matchVodStartWithLive(vs, liveObj);
                });
                const webUuid = matchWeb?.id || matchWeb?.vod_id || matchWeb?.video?.uuid;
                if (webUuid) {
                    const resolved = UUID_V7_RE.test(webUuid)
                        ? { uuid: webUuid }
                        : await resolveKickLegacyUuidToV7(webUuid, slug, liveObj, channelId);
                    if (resolved.uuid) {
                        return {
                            key: `kick:vod:${resolved.uuid}`,
                            url: `https://kick.com/${slug}/videos/${resolved.uuid}`,
                            title: (matchWeb.title || matchWeb.session_title || resolved.title || liveObj.title || '').trim(),
                            liveStreamId: String(matchWeb.livestream_id || liveObj.liveStreamId || ''),
                            streamStartMs: parseApiUtcDate(matchWeb.start_time || matchWeb.created_at) || uuidV7TimestampMs(resolved.uuid) || resolved.streamStartMs
                        };
                    }
                }
            }

            let vodsList = await httpGetJson(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`, { forceGm: true });
            if (!Array.isArray(vodsList)) {
                const chData = await httpGetJson(`https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`, { forceGm: true });
                vodsList = chData?.previous_livestreams || [];
            }
            if (!Array.isArray(vodsList)) return null;
            let matchVod = vodsList.find(item => {
                if (item?.video?.deleted_at || item?.video?.is_pruned) return false;
                const lsId = item.livestream_id || item.livestream?.id || item.id;
                if (liveObj.liveStreamId && lsId && String(lsId) === String(liveObj.liveStreamId)) return true;
                const vodStart = parseApiUtcDate(item.start_time || item.created_at);
                return liveObj.streamStartMs && vodStart && Math.abs(liveObj.streamStartMs - vodStart) <= 6 * 60 * 1000;
            });
            if (!matchVod && !liveObj.streamStartMs && !liveObj.liveStreamId) {
                matchVod = vodsList.find(item => {
                    if (item?.video?.deleted_at || item?.video?.is_pruned) return false;
                    return matchVodStartWithLive(parseApiUtcDate(item.start_time || item.created_at), liveObj);
                });
            }
            const rawUuid = matchVod?.vod_id || matchVod?.video?.vod_id || matchVod?.video?.uuid || matchVod?.uuid;
            if (!rawUuid) return null;
            const resolved = await resolveKickLegacyUuidToV7(rawUuid, slug, {
                ...liveObj,
                liveStreamId: liveObj.liveStreamId || String(matchVod.livestream_id || matchVod.id || ''),
                streamStartMs: liveObj.streamStartMs || parseApiUtcDate(matchVod.start_time || matchVod.created_at)
            }, channelId);
            if (!resolved.uuid) return null;
            return {
                key: `kick:vod:${resolved.uuid}`,
                url: `https://kick.com/${slug}/videos/${resolved.uuid}`,
                title: (matchVod.session_title || resolved.title || liveObj.title || '').trim(),
                liveStreamId: String(matchVod.livestream_id || matchVod.id || ''),
                streamStartMs: parseApiUtcDate(matchVod.start_time || matchVod.created_at) || resolved.streamStartMs
            };
        }

        if (platformKey === 'twitch') {
            const gqlRes = await httpGetJson('https://gql.twitch.tv/gql', {
                method: 'POST',
                forceGm: true,
                headers: { 'Client-ID': TWITCH_PUBLIC_CLIENT_ID, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    query: 'query($login:String!){user(login:$login){videos(first:15,type:ARCHIVE){edges{node{id title createdAt status lengthSeconds}}}}}',
                    variables: { login: String(slug).toLowerCase() }
                })
            });
            const nodes = (gqlRes?.data?.user?.videos?.edges || []).map(e => e?.node).filter(Boolean);
            let matchNode = null;
            if (liveObj.streamStartMs) {
                matchNode = nodes.find(node => {
                    const vodStart = parseApiUtcDate(node.createdAt);
                    return vodStart && Math.abs(liveObj.streamStartMs - vodStart) <= 6 * 60 * 1000;
                });
            }
            if (!matchNode && !liveObj.streamStartMs) {
                matchNode = nodes.find(node => {
                    const vodStart = parseApiUtcDate(node.createdAt);
                    if (!vodStart) return false;
                    if (node.status === 'RECORDING') {
                        const refTs = liveObj.firstTagAt || liveObj.updatedAt || Date.now();
                        return vodStart <= refTs + 2 * 60 * 1000;
                    }
                    const refTs = liveObj.firstTagAt || liveObj.tags?.[0]?.createdAt || liveObj.updatedAt;
                    const durMs = (Number(node.lengthSeconds) || 0) * 1000;
                    if (refTs && durMs > 0) return refTs >= vodStart - 60000 && refTs <= vodStart + durMs + 5 * 60 * 1000;
                    return matchVodStartWithLive(vodStart, liveObj);
                });
            }
            if (!matchNode?.id) return null;
            return {
                key: `twitch:vod:${matchNode.id}`,
                url: `https://www.twitch.tv/videos/${matchNode.id}`,
                title: (matchNode.title || liveObj.title || '').trim(),
                streamStartMs: parseApiUtcDate(matchNode.createdAt)
            };
        }
        return null;
    }
    async function runAutoCheckAllVods() {
        const store = getStore();
        let linkedCount = 0;
        let checkedCount = 0;
        for (const platformKey of ['kick', 'twitch']) {
            const channels = store.platforms?.[platformKey]?.channels || {};
            for (const [cKey, cObj] of Object.entries(channels)) {
                const unlinked = Object.entries(cObj.videos || {})
                    .filter(([, v]) => v.isLive && !v.vodKey && v.tags && v.tags.length > 0);
                if (!unlinked.length) continue;
                checkedCount += unlinked.length;
                const slug = (cObj.name || cKey).replace(/^@/, '');
                for (const [liveKey, liveObj] of unlinked) {
                    const vodMeta = await fetchChannelVodMatch(platformKey, slug, liveObj);
                    if (vodMeta && linkLiveEntryToVod(platformKey, cKey, liveKey, vodMeta)) linkedCount++;
                }
            }
        }
        return { checkedCount, linkedCount };
    }
    function queueChannelAutoCheck(platformKey, channelKey) {
        if (platformKey !== 'kick' && platformKey !== 'twitch') return;
        const id = `${platformKey}:${channelKey}`;
        if (offlineCheckQueued.has(id)) return;
        const store = getStore();
        const ch = store.platforms?.[platformKey]?.channels?.[channelKey];
        if (!Object.values(ch?.videos || {}).some(v => v.isLive && !v.vodKey && v.tags && v.tags.length > 0)) return;
        offlineCheckQueued.add(id);
        setTimeout(async () => {
            const unlinked = Object.entries(getStore().platforms?.[platformKey]?.channels?.[channelKey]?.videos || {})
                .filter(([, v]) => v.isLive && !v.vodKey && v.tags && v.tags.length > 0);
            if (!unlinked.length) return;
            const slug = (ch?.name || channelKey).replace(/^@/, '');
            for (const [liveKey, liveObj] of unlinked) {
                const vodMeta = await fetchChannelVodMatch(platformKey, slug, liveObj);
                if (vodMeta) linkLiveEntryToVod(platformKey, channelKey, liveKey, vodMeta);
            }
        }, 1500);
    }
    function extractSlugFromVideoMeta(videoMeta, channel, channelKey) {
        const fromChan = (channel?.name || channelKey || '').replace(/^@/, '');
        if (fromChan) return fromChan;
        if (videoMeta?.url) {
            try {
                const seg = new URL(videoMeta.url).pathname.split('/').filter(Boolean)[0];
                if (seg && seg !== 'videos') return seg;
            } catch { }
        }
        return '';
    }
    async function maybeRepairKickV4Entry(videoMeta, targetStore, persistFn, foundInfo = null) {
        if (!videoMeta?.url || !/kick\.com\//i.test(videoMeta.url)) return videoMeta;
        const m = UUID_ANY_RE.exec(videoMeta.url);
        if (!m || UUID_V7_RE.test(m[0])) return videoMeta;
        const legacyUuid = m[0];
        const slug = extractSlugFromVideoMeta(videoMeta, foundInfo?.channel, foundInfo?.channelKey) ||
            (videoMeta.channelSlug || videoMeta.channelName || '');
        if (!slug) return videoMeta;
        const resolved = await resolveKickLegacyUuidToV7(legacyUuid, slug, videoMeta);
        if (!resolved.uuid || resolved.uuid === legacyUuid) return videoMeta;

        const newKey = `kick:vod:${resolved.uuid}`;
        const newUrl = `https://kick.com/${slug}/videos/${resolved.uuid}`;
        if (foundInfo && targetStore) {
            const ch = targetStore.platforms?.[foundInfo.platformKey]?.channels?.[foundInfo.channelKey];
            if (ch?.videos?.[foundInfo.videoKey]) {
                const oldObj = ch.videos[foundInfo.videoKey];
                ch.videos[newKey] = {
                    ...oldObj,
                    vodKey: newKey,
                    url: newUrl,
                    title: resolved.title || oldObj.title
                };
                if (foundInfo.videoKey !== newKey) delete ch.videos[foundInfo.videoKey];
                persistFn();
                return { key: newKey, ...ch.videos[newKey] };
            }
        }
        return { ...videoMeta, key: newKey, vodKey: newKey, url: newUrl };
    }
    async function resolveLinkedMeta(videoMeta) {
        try {
            if (!videoMeta) return videoMeta;
            const store = getStore();
            const foundActive = findVideoEntryInStore(store, videoMeta.key, videoMeta.liveStreamId);
            if (foundActive) {
                const { platformKey, channelKey, channel, videoKey, video } = foundActive;
                if (video.vodKey) {
                    return platformKey === 'kick'
                        ? await maybeRepairKickV4Entry({ key: videoKey, ...video }, store, () => flushStore(true), foundActive)
                        : { key: videoKey, ...video };
                }
                if ((platformKey !== 'kick' && platformKey !== 'twitch') || !video.isLive) return { key: videoKey, ...video };
                const slug = extractSlugFromVideoMeta(video, channel, channelKey);
                if (!slug) return videoMeta;
                const vodMeta = await fetchChannelVodMatch(platformKey, slug, video);
                if (!vodMeta) return videoMeta;
                if (!linkLiveEntryToVod(platformKey, channelKey, videoKey, vodMeta)) return videoMeta;
                const newEntry = store.platforms?.[platformKey]?.channels?.[channelKey]?.videos?.[vodMeta.key];
                return newEntry ? { key: vodMeta.key, ...newEntry } : videoMeta;
            }

            let historyStore = normalizeStore(GM_getValue(HISTORY_KEY, null));
            const foundHist = findVideoEntryInStore(historyStore, videoMeta.key, videoMeta.liveStreamId);
            if (foundHist) {
                const { platformKey, channelKey, channel, videoKey, video } = foundHist;
                if (video.vodKey) {
                    return platformKey === 'kick'
                        ? await maybeRepairKickV4Entry({ key: videoKey, ...video }, historyStore, () => GM_setValue(HISTORY_KEY, historyStore), foundHist)
                        : { key: videoKey, ...video };
                }
                if ((platformKey !== 'kick' && platformKey !== 'twitch') || !video.isLive) return { key: videoKey, ...video };
                const slug = extractSlugFromVideoMeta(video, channel, channelKey);
                if (!slug) return videoMeta;
                const vodMeta = await fetchChannelVodMatch(platformKey, slug, video);
                if (!vodMeta) return videoMeta;
                if (!linkLiveEntryToVodInStore(historyStore, platformKey, channelKey, videoKey, vodMeta, () => GM_setValue(HISTORY_KEY, historyStore))) {
                    return videoMeta;
                }
                const newEntry = historyStore.platforms?.[platformKey]?.channels?.[channelKey]?.videos?.[vodMeta.key];
                return newEntry ? { key: vodMeta.key, ...newEntry } : videoMeta;
            }
            historyStore = null;

            if (videoMeta.isLive && !videoMeta.vodKey && (videoMeta.platform === 'kick' || videoMeta.platform === 'twitch')) {
                const slug = (videoMeta.channelSlug || videoMeta.channelName || '').replace(/^@/, '');
                if (!slug) return videoMeta;
                const vodMeta = await fetchChannelVodMatch(videoMeta.platform, slug, videoMeta);
                if (vodMeta) {
                    return {
                        ...videoMeta,
                        key: vodMeta.key,
                        url: vodMeta.url,
                        vodKey: vodMeta.key,
                        title: vodMeta.title || videoMeta.title,
                        streamStartMs: vodMeta.streamStartMs || videoMeta.streamStartMs,
                        isLive: false,
                        wasLive: true
                    };
                }
            }
            return videoMeta;
        } catch {
            return videoMeta;
        }
    }
    function findLatestMomentInfo(storeObj, onlyPlatform = null) {
        let bestTs = -1;
        let bestPlatform = null;
        let bestChannel = null;
        for (const [pKey, pObj] of Object.entries(storeObj?.platforms || {})) {
            if (onlyPlatform && pKey !== onlyPlatform) continue;
            for (const [cKey, cObj] of Object.entries(pObj.channels || {})) {
                for (const vObj of Object.values(cObj.videos || {})) {
                    const tags = vObj.tags || [];
                    if (!tags.length) continue;
                    let latestInVid = vObj.updatedAt || 0;
                    for (const t of tags) { if ((t.createdAt || 0) > latestInVid) latestInVid = t.createdAt; }
                    if (latestInVid > bestTs) {
                        bestTs = latestInVid;
                        bestPlatform = pKey;
                        bestChannel = cKey;
                    }
                }
            }
        }
        return { platform: bestPlatform, channel: bestChannel, ts: bestTs };
    }
    function countUnlinkedLives(storeObj) {
        let count = 0;
        for (const pKey of ['kick', 'twitch']) {
            for (const cObj of Object.values(storeObj?.platforms?.[pKey]?.channels || {})) {
                for (const vObj of Object.values(cObj.videos || {})) {
                    if (vObj.isLive && !vObj.vodKey && vObj.tags && vObj.tags.length > 0) count++;
                }
            }
        }
        return count;
    }
    function buildMergedHistoryStore() {
        const store = getStore();
        const merged = { platforms: {} };
        const historyRaw = normalizeStore(GM_getValue(HISTORY_KEY, null));
        const absorb = (src) => {
            for (const [pKey, pObj] of Object.entries(src.platforms || {})) {
                for (const [cKey, cObj] of Object.entries(pObj.channels || {})) {
                    ensurePlatformChannel(merged, pKey, cKey, cObj.name);
                    const dstVideos = merged.platforms[pKey].channels[cKey].videos;
                    for (const [vKey, vObj] of Object.entries(cObj.videos || {})) {
                        if (!vObj.tags || !vObj.tags.length) continue;
                        if (!dstVideos[vKey]) {
                            dstVideos[vKey] = { ...vObj, tags: [...vObj.tags] };
                        } else {
                            const seen = new Set(dstVideos[vKey].tags.map(t => `${t.id}|${t.time}`));
                            for (const t of vObj.tags) {
                                const sig = `${t.id}|${t.time}`;
                                if (!seen.has(sig)) {
                                    seen.add(sig);
                                    dstVideos[vKey].tags.push(t);
                                }
                            }
                            dstVideos[vKey].tags.sort((a, b) => a.time - b.time);
                        }
                    }
                }
            }
        };
        absorb(historyRaw);
        absorb(store);
        return merged;
    }
    function importBackupObject(parsed) {
        if (!parsed || typeof parsed !== 'object') throw new Error('inválido');
        const store = getStore();
        const absorbIntoStore = (targetStore, src) => {
            if (!src?.platforms) return;
            for (const [pKey, pObj] of Object.entries(src.platforms)) {
                for (const [cKey, cObj] of Object.entries(pObj.channels || {})) {
                    ensurePlatformChannel(targetStore, pKey, cKey, cObj.name);
                    Object.assign(targetStore.platforms[pKey].channels[cKey].videos, cObj.videos || {});
                }
            }
        };
        if (parsed.active || parsed.history) {
            if (parsed.active) absorbIntoStore(store, parsed.active);
            if (parsed.history) {
                let h = normalizeStore(GM_getValue(HISTORY_KEY, null));
                absorbIntoStore(h, parsed.history);
                GM_setValue(HISTORY_KEY, h);
                h = null;
            }
        } else if (parsed.platforms) {
            absorbIntoStore(store, parsed);
        } else {
            throw new Error('formato no reconocido');
        }
        flushStore(true);
    }
    function exportAllJson(notifyFn = showToast) {
        if (storeDirty) flushStore(true);
        const store = getStore();
        const mergedAll = buildMergedHistoryStore();
        const historyOnly = normalizeStore(GM_getValue(HISTORY_KEY, null));
        const payload = {
            version: 2,
            exportedAt: new Date().toISOString(),
            active: store,
            history: historyOnly,
            platforms: mergedAll.platforms
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `timetags-omni-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (typeof notifyFn === 'function') notifyFn('Backup descargado');
    }

    function matchesMediaEntry(media, meta) {
        if (!media || !meta) return false;
        return Boolean(
            media.key === meta.key ||
            (meta.vodKey && media.key === meta.vodKey) ||
            (meta.url && media.url === meta.url)
        );
    }
    function buildSeekTargetUrl(meta, seconds) {
        const sec = Math.max(0, Math.floor(Number(seconds) || 0));
        const cleanUrl = String(meta?.url || '').split('#')[0];
        if (!cleanUrl) return '';
        if (/^https:\/\/www\.youtube\.com\/watch\?/i.test(cleanUrl)) {
            const cleanedBase = cleanUrl.replace(/([?&])t=\d+s?/i, '$1').replace(/[?&]$/, '');
            return `${cleanedBase}${cleanedBase.includes('?') ? '&' : '?'}t=${sec}s#tt_seek=${sec}`;
        }
        return `${cleanUrl}#tt_seek=${sec}`;
    }
    async function openMoment(videoMeta, seconds, options = {}) {
        const background = Boolean(options.background);
        const allowCurrentTabSeek = Boolean(options.allowCurrentTabSeek);
        const feedbackFn = options.feedbackFn || showToast;
        const sec = Math.max(0, Math.floor(Number(seconds) || 0));

        if (!IS_HUB_PAGE && allowCurrentTabSeek && !background && currentMedia && !currentMedia.isLive) {
            const res = seekToVod(sec);
            feedbackFn(res.ok ? `Saltado a ${formatTime(sec)}` : res.reason);
            try { window.focus(); } catch { }
            return;
        }

        let meta = videoMeta;
        if (meta && ((meta.isLive && !meta.vodKey) || /kick\.com\//i.test(meta.url || ''))) {
            meta = await Promise.race([
                resolveLinkedMeta(meta),
                new Promise(r => setTimeout(() => r(meta), 2200))
            ]) || meta;
        }

        if (meta && meta.isLive && !meta.vodKey) {
            const p = meta.platform || (String(meta.key || '').startsWith('kick:') ? 'kick' : (String(meta.key || '').startsWith('twitch:') ? 'twitch' : ''));
            if (p === 'kick' || p === 'twitch') {
                feedbackFn('El VOD aún no existe o está desactivado en este canal');
                return;
            }
        }

        const targetUrl = buildSeekTargetUrl(meta, sec);
        if (!targetUrl) return;

        if (background) {
            GM_openInTab(targetUrl, { active: false, insert: true });
            feedbackFn(`Abierto en 2.º plano (${formatTime(sec)})`);
            return;
        }

        if (!IS_HUB_PAGE) {
            currentMedia = detectMediaContext();
            if (currentMedia && !currentMedia.isLive && matchesMediaEntry(currentMedia, meta)) {
                const res = seekToVod(sec);
                feedbackFn(res.ok ? `Saltado a ${formatTime(sec)}` : res.reason);
                try { window.focus(); } catch { }
                return;
            }
        }

        const isCurrentYtLive = !IS_HUB_PAGE && currentMedia?.isLive && currentMedia.platform === 'youtube';
        if (!isCurrentYtLive) {
            const reqId = `${TAB_INSTANCE_ID}_${Date.now()}`;
            pendingAckReqId = reqId;
            const waitAck = new Promise(resolve => {
                pendingAckResolve = resolve;
                setTimeout(() => {
                    if (pendingAckReqId === reqId) {
                        pendingAckReqId = null;
                        pendingAckResolve = null;
                        resolve(null);
                    }
                }, 450);
            });
            GM_setValue(CMD_KEY, {
                v: PROTOCOL_V,
                senderTabId: TAB_INSTANCE_ID,
                reqId,
                targetKey: meta.vodKey || meta.key,
                vodKey: meta.vodKey || null,
                targetUrl: String(meta.url || '').split('#')[0],
                seconds: sec,
                ts: Date.now()
            });
            const ack = await waitAck;
            if (ack) {
                feedbackFn(ack.ok ? `Saltado en pestaña abierta (${formatTime(sec)})` : ack.reason);
                return;
            }
        }

        GM_openInTab(targetUrl, { active: true, insert: true });
    }
    function attachMomentClicks(node, getVideoMeta, getSeconds, feedbackFn = showToast) {
        node.addEventListener('click', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            openMoment(getVideoMeta(), getSeconds(), { background: false, allowCurrentTabSeek: false, feedbackFn });
        });
        node.addEventListener('mousedown', (e) => {
            if (e.button === 1) e.preventDefault();
        });
        node.addEventListener('auxclick', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                openMoment(getVideoMeta(), getSeconds(), { background: true, allowCurrentTabSeek: false, feedbackFn });
            }
        });
    }

    function initHubPage() {
        archiveExpiredMoments();
        storeCache = normalizeStore(GM_getValue(STORE_KEY, storeCache));
        if (!document.head) {
            const h = document.createElement('head');
            document.documentElement.insertBefore(h, document.body);
        }
        document.head.textContent = '';
        document.body.textContent = '';
        document.title = 'TimeTags Omni — Biblioteca Completa';
        const style = document.createElement('style');
        style.textContent = `
            *{box-sizing:border-box}
            body{margin:0;padding:20px 22px 44px;background:#0f1014;color:#e4e4e7;font-family:"Roboto","Segoe UI",Arial,sans-serif;font-size:13px;line-height:1.45}
            .wrap{max-width:980px;margin:0 auto}
            .top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding-bottom:14px;border-bottom:1px solid #24262f;margin-bottom:14px}
            h1{font-size:19px;margin:0 0 2px;font-weight:700;color:#fafafa}
            .sub{color:#9ca3af;font-size:12px}
            .actions{display:flex;flex-wrap:wrap;gap:7px;align-items:center}
            .btn{background:#1d1f27;color:#f4f4f5;border:1px solid #2e313d;border-radius:7px;padding:6px 11px;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .14s,border-color .14s}
            .btn:hover{background:#292c37;border-color:#3f4354}
            .btn:disabled{opacity:.6;cursor:default}
            .btn.check-btn{border-color:rgba(62,166,255,.45);color:#7cc4ff}
            .btn.check-btn:hover{background:rgba(62,166,255,.15)}
            .btn.warn-btn{background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.55);color:#fbbf24;font-weight:700}
            .btn.warn-btn:hover{background:rgba(245,158,11,.24)}
            .btn.warn-btn.active{background:#f59e0b;color:#09090b;border-color:#f59e0b}
            .btn.warn-btn.muted{opacity:.45;background:#181920;border-color:#262832;color:#888;font-weight:500}
            .btn.danger{color:#f87171;border-color:rgba(248,113,113,.35)}
            .btn.danger:hover{background:rgba(248,113,113,.14)}
            .controls{display:flex;gap:8px;align-items:center;margin-bottom:12px}
            .search-input{flex:1;background:#16181f;color:#f4f4f5;border:1px solid #2e313d;border-radius:8px;padding:9px 12px;font-size:13.5px;outline:none}
            .search-input:focus{border-color:#3ea6ff}
            .filter-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:18px;padding:8px 10px;background:#16181f;border:1px solid #252834;border-radius:10px}
            .pills{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
            .pill{display:inline-flex;align-items:center;gap:7px;background:#1f222c;color:#d4d4d8;border:1px solid #303443;border-radius:8px;padding:7px 13px;font-size:13.5px;font-weight:600;cursor:pointer;transition:background .14s,border-color .14s,color .14s}
            .pill:hover{background:#2a2e3b;color:#fff}
            .pill.active{background:#3ea6ff;color:#09090b;border-color:#3ea6ff}
            .pill.history-pill{border-color:#3f4354;background:#1b1d26;color:#c4b5fd}
            .pill.history-pill:hover{background:#262936;color:#ddd6fe}
            .pill.history-pill.active{background:#8b5cf6;border-color:#8b5cf6;color:#09090b}
            .dot{width:9px;height:9px;border-radius:50%;flex-shrink:0}
            .pill-cnt{font-size:11.5px;opacity:.8;font-weight:500}
            .history-banner{padding:9px 12px;margin-bottom:14px;border-radius:8px;background:rgba(139,92,246,.12);border:1px solid rgba(139,92,246,.35);color:#ddd6fe;font-size:12.5px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px}
            .plat-block{margin-bottom:20px}
            .plat-title{font-size:14.5px;font-weight:700;margin:0 0 8px;padding:6px 11px;background:#16181f;border-left:3px solid #3ea6ff;border-radius:5px;display:flex;align-items:center;justify-content:space-between}
            .ch-accordion{margin:0 0 8px 6px;background:#15171e;border:1px solid #242733;border-radius:9px;overflow:hidden}
            .ch-hdr{display:flex;align-items:center;justify-content:space-between;width:100%;padding:9px 12px;background:transparent;border:none;color:#f4f4f5;font-size:13.5px;font-weight:600;cursor:pointer;text-align:left}
            .ch-hdr:hover{background:#1c1f29}
            .ch-hdr-left{display:flex;align-items:center;gap:8px;min-width:0}
            .ch-badge{font-size:11.5px;color:#9ca3af;background:#222531;padding:2px 8px;border-radius:10px;font-weight:500}
            .ch-body{padding:6px 12px 12px;border-top:1px solid #222531}
            .ym-title{font-size:12px;font-weight:700;color:#9ca3af;margin:10px 0 6px;text-transform:uppercase;letter-spacing:.5px}
            .vid-box{background:#1b1e27;border:1px solid #292d3b;border-radius:8px;padding:9px 11px;margin-bottom:8px}
            .vid-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px}
            .vid-name{font-weight:600;color:#fafafa;font-size:13px;overflow:hidden;text-overflow:ellipsis}
            .vid-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
            .vid-meta{font-size:11px;color:#9ca3af;white-space:nowrap}
            .vid-live-tag{font-size:10.5px;padding:1px 6px;border-radius:4px;background:rgba(245,158,11,.16);color:#fbbf24;border:1px solid rgba(245,158,11,.35)}
            .tag-row{display:flex;align-items:center;gap:8px;padding:3px 5px;border-radius:5px}
            .tag-row:hover{background:#242834}
            .time-btn{background:rgba(62,166,255,.16);color:#3ea6ff;border:none;border-radius:4px;padding:3px 8px;font-family:monospace;font-size:12px;font-weight:700;cursor:pointer;min-width:56px;text-align:center;flex-shrink:0}
            .time-btn:hover{background:rgba(62,166,255,.32)}
            .dt-chip{font-family:monospace;font-size:11px;color:#9ca3af;background:#14161d;border:1px solid #262936;border-radius:4px;padding:2px 6px;flex-shrink:0;white-space:nowrap}
            .tag-note{flex:1;min-width:0;background:transparent;border:1px solid transparent;color:#e4e4e7;font-size:12.5px;padding:3px 6px;border-radius:4px;outline:none}
            .tag-note:focus{background:#0f1014;border-color:#3ea6ff}
            .tag-note-static{flex:1;min-width:0;color:#d4d4d8;font-size:12.5px;padding:2px 4px}
            .empty{color:#71717a;padding:34px 0;text-align:center;font-size:13px}
        `;
        document.head.appendChild(style);
        const hubState = {
            needsAutoSelect: true,
            filterPlat: 'all',
            histPlat: 'all',
            search: '',
            showHistory: false,
            onlyUnlinked: false,
            statusMsg: '',
            openChannels: new Set(),
            historyOpenChannels: new Set()
        };
        const renderHub = () => {
            if (storeDirty) flushStore(true);
            storeCache = normalizeStore(GM_getValue(STORE_KEY, storeCache));
            if (hubState.needsAutoSelect) {
                hubState.needsAutoSelect = false;
                hubState.openChannels.clear();
                const latest = findLatestMomentInfo(storeCache);
                if (latest.platform && latest.channel) {
                    hubState.filterPlat = latest.platform;
                    hubState.openChannels.add(`${latest.platform}:${latest.channel}`);
                } else {
                    hubState.filterPlat = 'all';
                }
            }
            const prevScroll = document.documentElement?.scrollTop || 0;
            const wasSearchFocused = document.activeElement?.classList?.contains('search-input');
            document.body.textContent = '';
            const wrap = el('div', { className: 'wrap' });
            const platforms = storeCache.platforms || {};
            const platKeys = Object.keys(platforms);
            let totalActiveMoments = 0;
            let totalActiveChannels = 0;
            for (const pObj of Object.values(platforms)) {
                for (const cObj of Object.values(pObj.channels || {})) {
                    let chHas = false;
                    for (const vObj of Object.values(cObj.videos || {})) {
                        const n = (vObj.tags || []).length;
                        if (n > 0) {
                            totalActiveMoments += n;
                            chHas = true;
                        }
                    }
                    if (chHas) totalActiveChannels++;
                }
            }
            const unlinkedCount = countUnlinkedLives(storeCache);
            const statusText = hubState.statusMsg || `${totalActiveMoments} momentos activos · ${totalActiveChannels} canales`;
            const statusEl = el('span', { className: 'sub', textContent: statusText });
            const notifyHub = (msg) => {
                hubState.statusMsg = msg;
                statusEl.textContent = msg;
            };
            const fileInput = el('input', {
                type: 'file',
                accept: 'application/json',
                style: 'display:none;',
                onchange: (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => {
                        try {
                            importBackupObject(JSON.parse(String(reader.result || '{}')));
                            archiveExpiredMoments();
                            hubState.needsAutoSelect = true;
                            hubState.statusMsg = 'JSON importado correctamente';
                            renderHub();
                        } catch {
                            notifyHub('Error: JSON inválido');
                        }
                    };
                    reader.readAsText(file);
                }
            });
            const autoCheckBtn = el('button', {
                className: 'btn check-btn',
                textContent: '✓ Auto-Check',
                title: 'Buscar y vincular automáticamente VODs pendientes de Kick y Twitch',
                onclick: async () => {
                    autoCheckBtn.disabled = true;
                    autoCheckBtn.textContent = 'Verificando...';
                    const res = await runAutoCheckAllVods();
                    archiveExpiredMoments();
                    autoCheckBtn.disabled = false;
                    autoCheckBtn.textContent = '✓ Auto-Check';
                    hubState.statusMsg = res.checkedCount === 0
                        ? 'Todo verificado: sin directos pendientes'
                        : `Auto-Check: ${res.linkedCount} vinculado(s) de ${res.checkedCount} pendiente(s)`;
                    renderHub();
                }
            });
            const unlinkedBtn = el('button', {
                className: 'btn warn-btn' +
                    (hubState.onlyUnlinked ? ' active' : '') +
                    (unlinkedCount === 0 ? ' muted' : ''),
                textContent: `! (${unlinkedCount})`,
                title: unlinkedCount > 0 ? 'Filtrar directos sin VOD' : 'Sin directos pendientes',
                onclick: () => {
                    if (unlinkedCount === 0 && !hubState.onlyUnlinked) {
                        notifyHub('No hay directos pendientes por vincular');
                        return;
                    }
                    hubState.showHistory = false;
                    hubState.onlyUnlinked = !hubState.onlyUnlinked;
                    if (hubState.onlyUnlinked) hubState.filterPlat = 'all';
                    renderHub();
                }
            });
            wrap.appendChild(el('div', { className: 'top' }, [
                el('div', {}, [el('h1', { textContent: 'TimeTags Omni — Biblioteca Completa' }), statusEl]),
                el('div', { className: 'actions' }, [
                    fileInput, autoCheckBtn, unlinkedBtn,
                    el('button', { className: 'btn', textContent: 'Importar JSON', onclick: () => fileInput.click() }),
                    el('button', { className: 'btn', textContent: 'Backup JSON', onclick: () => exportAllJson(notifyHub) })
                ])
            ]));
            const searchInput = el('input', {
                className: 'search-input',
                type: 'text',
                value: hubState.search,
                placeholder: 'Buscar por canal, título del video o descripción... (Atajo: /)',
                oninput: () => {
                    hubState.search = searchInput.value;
                    renderList();
                }
            });
            wrap.appendChild(el('div', { className: 'controls' }, [searchInput]));
            const leftPills = el('div', { className: 'pills' });
            const sourceForPills = hubState.showHistory ? buildMergedHistoryStore() : storeCache;
            const pillPlatforms = Object.keys(sourceForPills.platforms || {});
            const countPlatMoments = (pKey) => {
                let n = 0;
                for (const cObj of Object.values(sourceForPills.platforms?.[pKey]?.channels || {})) {
                    for (const vObj of Object.values(cObj.videos || {})) n += (vObj.tags || []).length;
                }
                return n;
            };
            const totalSourceMoments = pillPlatforms.reduce((acc, k) => acc + countPlatMoments(k), 0);
            const addPill = (key, label, count, dotColor = null) => {
                const isActive = !hubState.showHistory && (hubState.filterPlat === key);
                const children = [];
                if (dotColor) children.push(el('span', { className: 'dot', style: `background:${dotColor};` }));
                children.push(el('span', { textContent: label }), el('span', { className: 'pill-cnt', textContent: `(${count})` }));
                leftPills.appendChild(el('button', {
                    className: 'pill' + (isActive ? ' active' : ''),
                    onclick: () => {
                        hubState.showHistory = false;
                        hubState.onlyUnlinked = false;
                        hubState.filterPlat = key;
                        renderHub();
                    }
                }, children));
            };
            addPill('all', 'Todas', totalSourceMoments);
            for (const pKey of pillPlatforms) {
                const pMeta = PLATFORM_META[pKey] || { label: pKey, color: '#3ea6ff' };
                const cnt = countPlatMoments(pKey);
                if (cnt > 0) addPill(pKey, pMeta.label, cnt, pMeta.color);
            }
            wrap.appendChild(el('div', { className: 'filter-bar' }, [
                leftPills,
                el('button', {
                    className: 'pill history-pill' + (hubState.showHistory ? ' active' : ''),
                    textContent: 'Historial',
                    title: 'Ver todo el registro histórico (activos + marcas archivadas > 2 meses)',
                    onclick: () => {
                        hubState.showHistory = !hubState.showHistory;
                        hubState.onlyUnlinked = false;
                        renderHub();
                    }
                })
            ]));
            const listContainer = el('div');
            wrap.appendChild(listContainer);
            document.body.appendChild(wrap);
            if (wasSearchFocused) {
                searchInput.focus();
                const len = searchInput.value.length;
                searchInput.setSelectionRange(len, len);
            }
            if (prevScroll > 0) document.documentElement.scrollTop = prevScroll;

            function renderList() {
                listContainer.textContent = '';
                const q = hubState.search.trim().toLowerCase();
                if (hubState.showHistory) {
                    renderHistoryView(sourceForPills, q);
                    return;
                }
                const filterPlat = hubState.filterPlat || 'all';
                let renderedAny = false;
                for (const pKey of platKeys) {
                    if (filterPlat !== 'all' && filterPlat !== pKey) continue;
                    const pMeta = PLATFORM_META[pKey] || { label: pKey, color: '#3ea6ff' };
                    const channels = platforms[pKey]?.channels || {};
                    const channelEntries = Object.entries(channels).map(([cKey, cObj]) => {
                        const cName = cObj.name || cKey;
                        const videos = Object.entries(cObj.videos || {}).filter(([, v]) => {
                            if (!v.tags || !v.tags.length) return false;
                            if (hubState.onlyUnlinked && !(v.isLive && !v.vodKey)) return false;
                            return true;
                        });
                        let latest = 0;
                        let totalTags = 0;
                        const matchedVideos = [];
                        for (const [vKey, vObj] of videos) {
                            const filteredTags = !q
                                ? vObj.tags
                                : vObj.tags.filter(t =>
                                    cName.toLowerCase().includes(q) ||
                                    (vObj.title || '').toLowerCase().includes(q) ||
                                    (t.text || '').toLowerCase().includes(q)
                                );
                            if (!filteredTags.length) continue;
                            totalTags += filteredTags.length;
                            if ((vObj.updatedAt || 0) > latest) latest = vObj.updatedAt || 0;
                            matchedVideos.push({ key: vKey, platform: pKey, channelKey: cKey, channelName: cName, ...vObj, visibleTags: filteredTags });
                        }
                        return { cKey, cName, latest, totalTags, matchedVideos };
                    }).filter(ch => ch.matchedVideos.length > 0).sort((a, b) => b.latest - a.latest);
                    if (!channelEntries.length) continue;
                    renderedAny = true;
                    const platEl = el('div', { className: 'plat-block' }, [
                        el('div', { className: 'plat-title', style: `border-left-color:${pMeta.color};` }, [
                            el('span', { textContent: pMeta.label }),
                            el('span', { className: 'sub', textContent: `${channelEntries.length} canal(es)` })
                        ])
                    ]);
                    for (const ch of channelEntries) {
                        const accId = `${pKey}:${ch.cKey}`;
                        const isExpanded = Boolean(q) || hubState.onlyUnlinked || hubState.openChannels.has(accId);
                        const chAcc = el('div', { className: 'ch-accordion' }, [
                            el('button', {
                                className: 'ch-hdr',
                                onclick: () => {
                                    if (hubState.openChannels.has(accId)) hubState.openChannels.delete(accId);
                                    else hubState.openChannels.add(accId);
                                    renderList();
                                }
                            }, [
                                el('div', { className: 'ch-hdr-left' }, [
                                    el('span', { textContent: isExpanded ? '▾' : '▸' }),
                                    el('span', { className: 'dot', style: `background:${pMeta.color};` }),
                                    el('span', { textContent: ch.cName })
                                ]),
                                el('span', { className: 'ch-badge', textContent: `${ch.totalTags} momentos` })
                            ])
                        ]);
                        if (isExpanded) {
                            const chBody = el('div', { className: 'ch-body' });
                            const byYm = new Map();
                            for (const v of ch.matchedVideos) {
                                const y = v.year || new Date().getFullYear();
                                const m = v.month || 1;
                                const ymNum = y * 100 + m;
                                if (!byYm.has(ymNum)) byYm.set(ymNum, { y, m, items: [] });
                                byYm.get(ymNum).items.push(v);
                            }
                            for (const [, group] of Array.from(byYm.entries()).sort((a, b) => b[0] - a[0])) {
                                chBody.appendChild(el('div', { className: 'ym-title', textContent: `${MONTHS_ES[group.m - 1]} ${group.y}` }));
                                group.items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                                for (const v of group.items) {
                                    const vidBox = el('div', { className: 'vid-box' });
                                    const hdrRight = [];
                                    if (v.isLive && !v.vodKey) hdrRight.push(el('span', { className: 'vid-live-tag', textContent: 'LIVE sin VOD' }));
                                    else if (v.wasLive && v.vodKey) hdrRight.push(el('span', { className: 'vid-meta', textContent: 'VOD vinculado' }));
                                    hdrRight.push(el('span', { className: 'vid-meta', textContent: formatShortDate(v.day, v.month) }));
                                    hdrRight.push(el('button', {
                                        className: 'btn',
                                        style: 'padding:2px 7px;font-size:11px;',
                                        textContent: 'Copiar',
                                        onclick: () => {
                                            const lines = v.tags.map(t => `${formatTime(t.time)} ${t.text}`.trim());
                                            if (getConfig().includeUrlOnCopy && v.url) lines.push(v.url);
                                            if (copyText(lines.join('\n'))) notifyHub(`Copiadas ${v.tags.length} marcas`);
                                        }
                                    }));
                                    if (v.isLive && !v.vodKey && v.vodArchiveUrl) {
                                        hdrRight.push(el('button', {
                                            className: 'btn',
                                            style: 'padding:2px 7px;font-size:11px;color:#3ea6ff;',
                                            textContent: 'VODs',
                                            onclick: () => GM_openInTab(v.vodArchiveUrl, { active: true, insert: true })
                                        }));
                                    }
                                    hdrRight.push(el('button', {
                                        className: 'btn danger',
                                        style: 'padding:2px 7px;font-size:11px;',
                                        textContent: 'Borrar',
                                        onclick: () => {
                                            if (confirm(`¿Borrar todas las marcas de "${v.title}"?`)) {
                                                deleteVideoByKey(pKey, ch.cKey, v.key);
                                                renderHub();
                                            }
                                        }
                                    }));
                                    vidBox.appendChild(el('div', { className: 'vid-hdr' }, [
                                        el('span', { className: 'vid-name', textContent: v.title }),
                                        el('div', { className: 'vid-actions' }, hdrRight)
                                    ]));
                                    for (const t of v.visibleTags) {
                                        const timeBtn = el('button', {
                                            className: 'time-btn',
                                            textContent: formatTime(t.time),
                                            title: 'Clic izq: abrir VOD · Clic central: abrir en 2.º plano'
                                        });
                                        attachMomentClicks(timeBtn, () => v, () => t.time, notifyHub);
                                        const noteInput = el('input', {
                                            className: 'tag-note',
                                            type: 'text',
                                            value: t.text || '',
                                            placeholder: 'Sin nota...',
                                            oninput: () => {
                                                const realTag = storeCache.platforms?.[pKey]?.channels?.[ch.cKey]?.videos?.[v.key]?.tags?.find(x => x.id === t.id);
                                                if (realTag) {
                                                    realTag.text = noteInput.value;
                                                    flushStore(false);
                                                }
                                            }
                                        });
                                        vidBox.appendChild(el('div', { className: 'tag-row' }, [
                                            timeBtn,
                                            el('span', { className: 'dt-chip', textContent: formatDayAndHourMin(t, v) }),
                                            noteInput,
                                            el('button', {
                                                className: 'btn danger',
                                                style: 'padding:1px 6px;font-size:11px;',
                                                textContent: '×',
                                                onclick: () => {
                                                    const realVid = storeCache.platforms?.[pKey]?.channels?.[ch.cKey]?.videos?.[v.key];
                                                    if (!realVid) return;
                                                    realVid.tags = realVid.tags.filter(x => x.id !== t.id);
                                                    if (realVid.tags.length === 0) deleteVideoByKey(pKey, ch.cKey, v.key);
                                                    else flushStore(true);
                                                    renderHub();
                                                }
                                            })
                                        ]));
                                    }
                                    chBody.appendChild(vidBox);
                                }
                            }
                            chAcc.appendChild(chBody);
                        }
                        platEl.appendChild(chAcc);
                    }
                    listContainer.appendChild(platEl);
                }
                if (!renderedAny) {
                    listContainer.appendChild(el('div', {
                        className: 'empty',
                        textContent: hubState.onlyUnlinked ? 'No hay directos sin vincular a un VOD.' : (q ? 'Sin resultados para esa búsqueda.' : 'Todavía no guardaste momentos.')
                    }));
                }
            }
            function renderHistoryView(mergedStore, q) {
                const histPlatforms = Object.keys(mergedStore.platforms || {});
                const histFilter = hubState.histPlat || 'all';
                let histCount = 0;
                for (const pKey of histPlatforms) {
                    for (const cObj of Object.values(mergedStore.platforms[pKey]?.channels || {})) {
                        for (const vObj of Object.values(cObj.videos || {})) histCount += (vObj.tags || []).length;
                    }
                }
                const subPills = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;' });
                const addHistPill = (k, lbl) => {
                    subPills.appendChild(el('button', {
                        className: 'btn',
                        style: histFilter === k ? 'background:#8b5cf6;color:#09090b;border-color:#8b5cf6;font-weight:700;' : '',
                        textContent: lbl,
                        onclick: () => { hubState.histPlat = k; renderList(); }
                    }));
                };
                addHistPill('all', `Todas (${histCount})`);
                for (const pk of histPlatforms) addHistPill(pk, PLATFORM_META[pk]?.label || pk);
                listContainer.appendChild(el('div', { className: 'history-banner' }, [
                    el('span', { textContent: 'Historial completo (activos + marcas archivadas > 2 meses de directos).' }),
                    subPills
                ]));
                const videoLookup = new Map();
                let vidSeq = 0;
                const delegatedBox = el('div');
                delegatedBox.addEventListener('click', (e) => {
                    const btn = e.target?.closest?.('[data-hvid]');
                    if (!btn || e.button !== 0) return;
                    e.preventDefault();
                    const vMeta = videoLookup.get(btn.getAttribute('data-hvid'));
                    if (vMeta) openMoment(vMeta, Number(btn.getAttribute('data-hsec') || 0), { background: false, allowCurrentTabSeek: false, feedbackFn: notifyHub });
                });
                delegatedBox.addEventListener('mousedown', (e) => {
                    if (e.button === 1 && e.target?.closest?.('[data-hvid]')) e.preventDefault();
                });
                delegatedBox.addEventListener('auxclick', (e) => {
                    if (e.button !== 1) return;
                    const btn = e.target?.closest?.('[data-hvid]');
                    if (!btn) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const vMeta = videoLookup.get(btn.getAttribute('data-hvid'));
                    if (vMeta) openMoment(vMeta, Number(btn.getAttribute('data-hsec') || 0), { background: true, allowCurrentTabSeek: false, feedbackFn: notifyHub });
                });
                let hasAny = false;
                for (const pKey of histPlatforms) {
                    if (histFilter !== 'all' && histFilter !== pKey) continue;
                    const pMeta = PLATFORM_META[pKey] || { label: pKey, color: '#3ea6ff' };
                    const channels = mergedStore.platforms[pKey]?.channels || {};
                    const chList = Object.entries(channels).map(([cKey, cObj]) => {
                        const cName = cObj.name || cKey;
                        const videos = [];
                        let total = 0;
                        let latest = 0;
                        for (const [vKey, vObj] of Object.entries(cObj.videos || {})) {
                            const filtered = !q
                                ? (vObj.tags || [])
                                : (vObj.tags || []).filter(t =>
                                    cName.toLowerCase().includes(q) ||
                                    (vObj.title || '').toLowerCase().includes(q) ||
                                    (t.text || '').toLowerCase().includes(q)
                                );
                            if (!filtered.length) continue;
                            total += filtered.length;
                            if ((vObj.updatedAt || 0) > latest) latest = vObj.updatedAt || 0;
                            videos.push({ key: vKey, ...vObj, visibleTags: filtered });
                        }
                        return { cKey, cName, total, latest, videos };
                    }).filter(x => x.videos.length > 0).sort((a, b) => b.latest - a.latest);
                    if (!chList.length) continue;
                    hasAny = true;
                    const platEl = el('div', { className: 'plat-block' }, [
                        el('div', { className: 'plat-title', style: `border-left-color:${pMeta.color};`, textContent: pMeta.label })
                    ]);
                    for (const ch of chList) {
                        const hId = `hist:${pKey}:${ch.cKey}`;
                        const isOpen = Boolean(q) || hubState.historyOpenChannels.has(hId);
                        const chAcc = el('div', { className: 'ch-accordion' }, [
                            el('button', {
                                className: 'ch-hdr',
                                onclick: () => {
                                    if (hubState.historyOpenChannels.has(hId)) hubState.historyOpenChannels.delete(hId);
                                    else hubState.historyOpenChannels.add(hId);
                                    renderList();
                                }
                            }, [
                                el('div', { className: 'ch-hdr-left' }, [
                                    el('span', { textContent: isOpen ? '▾' : '▸' }),
                                    el('span', { className: 'dot', style: `background:${pMeta.color};` }),
                                    el('span', { textContent: ch.cName })
                                ]),
                                el('span', { className: 'ch-badge', textContent: `${ch.total} momentos` })
                            ])
                        ]);
                        if (isOpen) {
                            const chBody = el('div', { className: 'ch-body' });
                            const byYm = new Map();
                            for (const v of ch.videos) {
                                const y = v.year || new Date().getFullYear();
                                const m = v.month || 1;
                                const ym = y * 100 + m;
                                if (!byYm.has(ym)) byYm.set(ym, { y, m, items: [] });
                                byYm.get(ym).items.push(v);
                            }
                            for (const [, grp] of Array.from(byYm.entries()).sort((a, b) => b[0] - a[0])) {
                                chBody.appendChild(el('div', { className: 'ym-title', textContent: `${MONTHS_ES[grp.m - 1]} ${grp.y}` }));
                                grp.items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                                for (const v of grp.items) {
                                    const seqKey = String(++vidSeq);
                                    videoLookup.set(seqKey, { platform: pKey, channelKey: ch.cKey, channelName: ch.cName, ...v });
                                    const vidBox = el('div', { className: 'vid-box' }, [
                                        el('div', { className: 'vid-hdr' }, [
                                            el('span', { className: 'vid-name', textContent: v.title }),
                                            el('span', { className: 'vid-meta', textContent: formatShortDate(v.day, v.month) })
                                        ])
                                    ]);
                                    for (const t of v.visibleTags) {
                                        vidBox.appendChild(el('div', { className: 'tag-row' }, [
                                            el('button', {
                                                className: 'time-btn',
                                                'data-hvid': seqKey,
                                                'data-hsec': String(t.time),
                                                title: 'Clic izq: abrir VOD · Clic central: abrir en 2.º plano',
                                                textContent: formatTime(t.time)
                                            }),
                                            el('span', { className: 'dt-chip', textContent: formatDayAndHourMin(t, v) }),
                                            el('span', { className: 'tag-note-static', textContent: t.text || '(Sin nota)' })
                                        ]));
                                    }
                                    chBody.appendChild(vidBox);
                                }
                            }
                            chAcc.appendChild(chBody);
                        }
                        platEl.appendChild(chAcc);
                    }
                    delegatedBox.appendChild(platEl);
                }
                if (!hasAny) {
                    delegatedBox.appendChild(el('div', {
                        className: 'empty',
                        textContent: q ? 'Sin resultados en el historial.' : 'El historial está vacío.'
                    }));
                }
                listContainer.appendChild(delegatedBox);
            }
            renderList();
        };

        renderHub();
        window.addEventListener('beforeunload', () => { if (storeDirty) flushStore(true); });
        window.addEventListener('focus', () => renderHub());
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && storeDirty) flushStore(true);
            else if (!document.hidden) renderHub();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
                e.preventDefault();
                document.querySelector('.search-input')?.focus();
            }
        });
        GM_addValueChangeListener(STORE_KEY, (_name, _old, newVal, remote) => {
            if (!remote) return;
            if (storeDirty) flushStore(true);
            storeCache = normalizeStore(newVal);
            renderHub();
        });
        GM_addValueChangeListener(HISTORY_KEY, (_name, _old, _newVal, remote) => {
            if (remote && hubState.showHistory) renderHub();
        });
        GM_addValueChangeListener(HUB_CMD_KEY, (_name, _old, cmd, remote) => {
            if (!remote || !cmd?.reqId) return;
            GM_setValue(HUB_ACK_KEY, { reqId: cmd.reqId, ts: Date.now() });
            try { window.focus(); } catch { }
            renderHub();
        });
    }

    function openExpandedTab() {
        const reqId = `${TAB_INSTANCE_ID}_${Date.now()}`;
        pendingHubAckReqId = reqId;
        const waitAck = new Promise(resolve => {
            pendingHubAckResolve = resolve;
            setTimeout(() => {
                if (pendingHubAckReqId === reqId) {
                    pendingHubAckReqId = null;
                    pendingHubAckResolve = null;
                    resolve(null);
                }
            }, 400);
        });
        GM_setValue(HUB_CMD_KEY, { reqId, ts: Date.now() });
        waitAck.then(ack => {
            if (!ack) GM_openInTab(HUB_URL, { active: true, insert: true });
        });
    }
    function getActiveVideo(platform) {
        if (platform === 'youtube') {
            return (
                document.querySelector('#movie_player video.html5-main-video') ||
                document.querySelector('ytd-watch-flexy video.html5-main-video')
            );
        }
        const fs = document.fullscreenElement;
        if (fs) {
            const fsVid = fs.tagName === 'VIDEO' ? fs : fs.querySelector('video');
            if (fsVid) return fsVid;
        }
        const videos = Array.from(document.querySelectorAll('video'));
        if (!videos.length) return null;
        if (videos.length === 1) return videos[0];
        let best = null;
        let bestScore = -1;
        const vh = window.innerHeight || 800;
        const vw = window.innerWidth || 1200;
        const cx = vw / 2;
        const cy = vh / 2;
        for (const v of videos) {
            if (v.readyState === 0 && v.videoWidth === 0) continue;
            const r = v.getBoundingClientRect();
            if (r.width < 60 || r.height < 45) continue;
            const st = getComputedStyle(v);
            if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
            const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
            const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
            const visArea = visW * visH;
            if (visArea === 0) continue;
            const centerDist = Math.hypot((r.left + r.width / 2) - cx, (r.top + r.height / 2) - cy);
            const score = visArea + (v.paused ? 0 : 2000000) + (v.muted ? 0 : 400000) + Math.max(0, 300000 - centerDist * 400);
            if (score > bestScore) {
                bestScore = score;
                best = v;
            }
        }
        return best;
    }

    async function fetchKickLiveMeta(slug) {
        let res = await httpGetJsonDetailed(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`);
        if (!res.ok) res = await httpGetJsonDetailed(`https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`);
        if (!res.ok || !res.data) return { networkError: true, meta: null };
        const data = res.data;
        if (data.id) setBounded(kickChannelIdCache, String(slug).toLowerCase(), Number(data.id), 30);
        if (!data.livestream) return { networkError: false, meta: null };
        const ls = data.livestream;
        const lsId = ls.id ? String(ls.id) : null;
        const startMs = parseApiUtcDate(ls.start_time || ls.created_at);
        let liveVodMeta = null;
        if (data.id) {
            const webList = await fetchKickWebVideos(Number(data.id));
            if (Array.isArray(webList)) {
                const match = webList.find(item => {
                    if (!item || item.deleted_at || item.is_pruned) return false;
                    if (lsId && item.livestream_id && String(item.livestream_id) === lsId) return true;
                    const vs = parseApiUtcDate(item.start_time || item.created_at) || uuidV7TimestampMs(item.id);
                    return startMs && vs && Math.abs(startMs - vs) <= 6 * 60 * 1000;
                });
                if (match?.id && UUID_V7_RE.test(match.id)) {
                    liveVodMeta = {
                        key: `kick:vod:${match.id}`,
                        url: `https://kick.com/${slug}/videos/${match.id}`,
                        title: (match.title || match.session_title || ls.session_title || '').trim(),
                        liveStreamId: lsId,
                        streamStartMs: parseApiUtcDate(match.start_time || match.created_at) || uuidV7TimestampMs(match.id) || startMs
                    };
                }
            }
        }
        return {
            networkError: false,
            meta: {
                ts: Date.now(),
                streamId: lsId,
                title: (ls.session_title || '').trim() || slug,
                startMs,
                liveVodMeta
            }
        };
    }
    async function fetchTwitchLiveMeta(login) {
        const res = await httpGetJsonDetailed('https://gql.twitch.tv/gql', {
            method: 'POST',
            forceGm: true,
            headers: { 'Client-ID': TWITCH_PUBLIC_CLIENT_ID, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: 'query($login:String!){user(login:$login){stream{id title createdAt}videos(first:5,type:ARCHIVE){edges{node{id title createdAt status}}}}}',
                variables: { login: String(login).toLowerCase() }
            })
        });
        if (!res.ok || !res.data?.data?.user) return { networkError: true, meta: null };
        const user = res.data.data.user;
        if (!user.stream) return { networkError: false, meta: null };
        const startMs = parseApiUtcDate(user.stream.createdAt);
        let liveVodMeta = null;
        const matchNode = (user.videos?.edges || []).map(e => e?.node).find(node => {
            if (!node?.id) return false;
            if (node.status === 'RECORDING') return true;
            const vs = parseApiUtcDate(node.createdAt);
            return startMs && vs && Math.abs(startMs - vs) <= 6 * 60 * 1000;
        });
        if (matchNode?.id) {
            liveVodMeta = {
                key: `twitch:vod:${matchNode.id}`,
                url: `https://www.twitch.tv/videos/${matchNode.id}`,
                title: (matchNode.title || user.stream.title || '').trim(),
                streamStartMs: parseApiUtcDate(matchNode.createdAt) || startMs
            };
        }
        return {
            networkError: false,
            meta: {
                ts: Date.now(),
                streamId: user.stream.id ? String(user.stream.id) : null,
                title: (user.stream.title || '').trim() || login,
                startMs,
                liveVodMeta
            }
        };
    }
    async function fetchKickVodMeta(uuid) {
        const cacheKey = `kick:${uuid}`;
        const cached = vodMetaCache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < 300000) return cached;
        const data = await httpGetJson(`https://kick.com/api/v1/video/${encodeURIComponent(uuid)}`);
        if (!data) {
            const v7Ts = uuidV7TimestampMs(uuid);
            if (!v7Ts) return null;
            const meta = { ts: Date.now(), streamId: null, startMs: v7Ts, title: '', channelSlug: '' };
            setBounded(vodMetaCache, cacheKey, meta, 24);
            return meta;
        }
        const ls = data.livestream || {};
        const meta = {
            ts: Date.now(),
            streamId: (data.livestream_id || ls.id) ? String(data.livestream_id || ls.id) : null,
            startMs: parseApiUtcDate(ls.start_time || ls.created_at || data.created_at) || uuidV7TimestampMs(uuid),
            title: (ls.session_title || data.session_title || '').trim(),
            channelSlug: ls.channel?.slug || ''
        };
        setBounded(vodMetaCache, cacheKey, meta, 24);
        return meta;
    }
    async function fetchTwitchVodMeta(vodId) {
        const cacheKey = `twitch:${vodId}`;
        const cached = vodMetaCache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < 300000) return cached;
        const res = await httpGetJson('https://gql.twitch.tv/gql', {
            method: 'POST',
            forceGm: true,
            headers: { 'Client-ID': TWITCH_PUBLIC_CLIENT_ID, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: 'query($id:ID!){video(id:$id){id title createdAt broadcastType owner{login}}}',
                variables: { id: String(vodId) }
            })
        });
        const vid = res?.data?.video;
        if (!vid) return null;
        const meta = {
            ts: Date.now(),
            streamId: null,
            startMs: parseApiUtcDate(vid.createdAt),
            title: (vid.title || '').trim(),
            channelSlug: vid.owner?.login || ''
        };
        setBounded(vodMetaCache, cacheKey, meta, 24);
        return meta;
    }
    function applyLiveMetaToMedia(media, meta) {
        if (!meta) return;
        if (meta.streamId) {
            media.liveStreamId = meta.streamId;
            media.key = `${media.platform}:live:${media.channelKey}:${meta.streamId}`;
        }
        if (meta.title) media.title = meta.title;
        if (meta.startMs) media.streamStartMs = meta.startMs;
        if (meta.liveVodMeta) media.liveVodMeta = meta.liveVodMeta;
        if (media.liveStreamId && storeCache) reconcileTemporaryLiveEntry(media);
    }
    async function ensureLiveMeta(media, waitMs = 0) {
        if (!media || !media.isLive || (media.platform !== 'kick' && media.platform !== 'twitch')) return null;
        const cKey = `${media.platform}:${media.channelKey}`;
        const cached = liveMetaCache.get(cKey);
        if (cached && (Date.now() - cached.ts) < 45000) {
            applyLiveMetaToMedia(media, cached);
            return cached;
        }
        let promise = liveMetaInFlight.get(cKey);
        if (!promise) {
            promise = (media.platform === 'kick'
                ? fetchKickLiveMeta(media.channelSlug || media.channelName)
                : fetchTwitchLiveMeta(media.channelSlug || media.channelName)
            ).then(res => {
                liveMetaInFlight.delete(cKey);
                if (res && res.meta) {
                    setBounded(liveMetaCache, cKey, res.meta, 24);
                    offlineLiveChannels.delete(cKey);
                    return res.meta;
                }
                if (res && !res.networkError) {
                    offlineLiveChannels.add(cKey);
                    if (storeCache) queueChannelAutoCheck(media.platform, media.channelKey);
                }
                return null;
            }).catch(() => {
                liveMetaInFlight.delete(cKey);
                return null;
            });
            liveMetaInFlight.set(cKey, promise);
        }
        if (waitMs > 0) {
            const result = await Promise.race([promise, new Promise(r => setTimeout(() => r(null), waitMs))]);
            if (result) applyLiveMetaToMedia(media, result);
            return result;
        }
        promise.then(res => {
            if (res && currentMedia && currentMedia.platform === media.platform && currentMedia.channelKey === media.channelKey && currentMedia.isLive) {
                applyLiveMetaToMedia(currentMedia, res);
                if (isPanelOpen && activeTab === 'mine') {
                    renderBody();
                    updateTabCounts();
                }
            }
        });
        return null;
    }
    async function tryAutoLinkCurrentVod(media) {
        if (!media || media.isLive || !media.vodId) return false;
        if (media.platform !== 'kick' && media.platform !== 'twitch') return false;
        let vodMeta = null;
        if (media.platform === 'kick') vodMeta = await fetchKickVodMeta(media.vodId);
        else if (media.platform === 'twitch') vodMeta = await fetchTwitchVodMeta(media.vodId);
        if (!vodMeta) return false;

        const targetChannelKey = vodMeta.channelSlug ? sanitizeKey(vodMeta.channelSlug) : media.channelKey;
        if (vodMeta.channelSlug) {
            media.channelKey = targetChannelKey;
            media.channelSlug = vodMeta.channelSlug;
            media.channelName = vodMeta.channelSlug;
        }
        if (vodMeta.title) media.title = vodMeta.title;

        const existingGeneric = findVideoEntry(media.key, null);
        if (existingGeneric && existingGeneric.channelKey === 'twitch_vod' && targetChannelKey !== 'twitch_vod') {
            saveTagsForMedia(media, existingGeneric.video.tags || [], true);
        }

        const candidates = findUnlinkedLiveForChannel(media.platform, targetChannelKey, media.key);
        if (!candidates.length && targetChannelKey !== media.channelKey) {
            candidates.push(...findUnlinkedLiveForChannel(media.platform, media.channelKey, media.key));
        }
        if (!candidates.length) return false;

        let matched = null;
        if (vodMeta.streamId) {
            matched = candidates.find(c =>
                c.liveStreamId === vodMeta.streamId ||
                (Array.isArray(c.liveStreamIds) && c.liveStreamIds.includes(vodMeta.streamId))
            );
        }
        if (!matched && vodMeta.startMs) {
            matched = candidates.find(c => c.streamStartMs && Math.abs(c.streamStartMs - vodMeta.startMs) <= 6 * 60 * 1000);
        }
        if (!matched && vodMeta.startMs) {
            matched = candidates.find(c => !c.streamStartMs && matchVodStartWithLive(vodMeta.startMs, c));
        }
        if (!matched) return false;

        const ok = linkLiveEntryToVod(media.platform, targetChannelKey, matched.key, {
            key: media.key,
            url: media.url,
            title: vodMeta.title || media.title,
            liveStreamId: vodMeta.streamId,
            streamStartMs: vodMeta.startMs
        });
        if (ok && isPanelOpen && activeTab === 'mine') {
            renderBody();
            updateTabCounts();
            showToast('VOD vinculado automáticamente');
        }
        return ok;
    }

    function isYoutubeLivePage() {
        const video = getActiveVideo('youtube');
        if (video && video.duration === Infinity) return true;
        const badge = document.querySelector('.ytp-live-badge');
        if (badge && !badge.hasAttribute('disabled')) {
            const st = getComputedStyle(badge);
            if (st.display !== 'none' && st.visibility !== 'hidden' && badge.offsetParent !== null) return true;
        }
        return false;
    }
    function detectMediaContext() {
        const platform = SITE_PLATFORM;
        if (!platform) return null;
        const path = location.pathname;
        const params = new URLSearchParams(location.search);

        if (platform === 'youtube') {
            let vid = null;
            if (path === '/watch') vid = params.get('v');
            else {
                const sm = /^\/shorts\/([A-Za-z0-9_-]{11})/.exec(path);
                vid = sm ? sm[1] : null;
            }
            if (!vid) return null;
            const chEl = document.querySelector('ytd-watch-metadata ytd-channel-name #text a, #owner #channel-name a');
            const channelName = (chEl?.textContent || '').trim() || 'Canal de YouTube';
            const channelHref = chEl?.getAttribute('href') || '';
            const channelKey = channelHref ? sanitizeKey(channelHref.replace(/^\/+/, '')) : sanitizeKey(channelName);
            const titleEl = document.querySelector('ytd-watch-metadata h1 yt-formatted-string, h1.ytd-watch-metadata');
            const title = (titleEl?.textContent || document.title.replace(/\s*-\s*YouTube$/i, '')).trim() || vid;
            return {
                platform: 'youtube',
                key: `yt:${vid}`,
                shortId: vid,
                url: `https://www.youtube.com/watch?v=${vid}`,
                channelKey,
                channelName,
                title,
                isLive: isYoutubeLivePage()
            };
        }

        if (platform === 'kick') {
            const segs = path.split('/').filter(Boolean);
            if (!segs.length) return null;
            const reserved = new Set(['categories', 'browse', 'following', 'search', 'settings', 'transactions', 'auth', 'terms', 'privacy']);
            if (reserved.has(segs[0].toLowerCase())) return null;
            const slug = segs[0];
            const channelKey = sanitizeKey(slug);
            const title = document.title.replace(/\s*[-|]\s*Kick.*$/i, '').trim() || slug;
            if (segs[1] === 'videos' && segs[2]) {
                return {
                    platform: 'kick',
                    key: `kick:vod:${segs[2]}`,
                    vodId: segs[2],
                    shortId: `VOD ${slug}`,
                    url: `https://kick.com/${slug}/videos/${segs[2]}`,
                    channelKey,
                    channelSlug: slug,
                    channelName: slug,
                    title,
                    isLive: false
                };
            }
            if (segs[1] === 'clips' && segs[2]) {
                return {
                    platform: 'kick',
                    key: `kick:clip:${segs[2]}`,
                    shortId: `Clip ${slug}`,
                    url: `https://kick.com/${slug}/clips/${segs[2]}`,
                    channelKey,
                    channelSlug: slug,
                    channelName: slug,
                    title,
                    isLive: false
                };
            }
            if (segs.length > 1) return null;
            const cKey = `kick:${channelKey}`;
            const seq = fallbackSessionState.get(cKey)?.seq || 1;
            const media = {
                platform: 'kick',
                key: `kick:live:${channelKey}:${getDateTag()}${seq > 1 ? `#s${seq}` : ''}`,
                shortId: `LIVE ${slug}`,
                url: `https://kick.com/${slug}`,
                vodArchiveUrl: `https://kick.com/${slug}/videos`,
                channelKey,
                channelSlug: slug,
                channelName: slug,
                title,
                isLive: true
            };
            const cachedMeta = liveMetaCache.get(cKey);
            if (cachedMeta) applyLiveMetaToMedia(media, cachedMeta);
            return media;
        }

        if (platform === 'twitch') {
            const segs = path.split('/').filter(Boolean);
            if (!segs.length) return null;
            if (segs[0] === 'videos' && segs[1]) {
                const chLink = document.querySelector('a[data-a-target="watch-username"], [data-a-target="stream-info-card-component__subtitle"] a, a[href$="/videos"]');
                const hrefSeg = chLink ? (chLink.getAttribute('href') || '').split('/').filter(Boolean)[0] : '';
                const chText = (chLink?.textContent || '').trim();
                const channelName = hrefSeg || chText || 'Twitch VOD';
                const channelKey = sanitizeKey(hrefSeg || channelName);
                return {
                    platform: 'twitch',
                    key: `twitch:vod:${segs[1]}`,
                    vodId: segs[1],
                    shortId: `VOD ${segs[1]}`,
                    url: `https://www.twitch.tv/videos/${segs[1]}`,
                    channelKey,
                    channelSlug: hrefSeg || channelName,
                    channelName,
                    title: document.title.replace(/\s*-\s*Twitch$/i, '').trim() || `VOD ${segs[1]}`,
                    isLive: false
                };
            }
            if (segs[1] === 'clip' && segs[2]) {
                return {
                    platform: 'twitch',
                    key: `twitch:clip:${segs[2]}`,
                    shortId: `Clip ${segs[0]}`,
                    url: `https://www.twitch.tv/${segs[0]}/clip/${segs[2]}`,
                    channelKey: sanitizeKey(segs[0]),
                    channelSlug: segs[0],
                    channelName: segs[0],
                    title: document.title.replace(/\s*-\s*Twitch$/i, '').trim() || segs[0],
                    isLive: false
                };
            }
            const reserved = new Set([
                'directory', 'downloads', 'jobs', 'turbo', 'settings', 'inventory',
                'drops', 'subscriptions', 'wallet', 'search', 'popout', 'moderator',
                'u', 'p', 'store', 'prime', 'team', 'communities'
            ]);
            if (reserved.has(segs[0].toLowerCase()) || segs.length > 1) return null;
            const slug = segs[0];
            const channelKey = sanitizeKey(slug);
            const cKey = `twitch:${channelKey}`;
            const seq = fallbackSessionState.get(cKey)?.seq || 1;
            const media = {
                platform: 'twitch',
                key: `twitch:live:${channelKey}:${getDateTag()}${seq > 1 ? `#s${seq}` : ''}`,
                shortId: `LIVE ${slug}`,
                url: `https://www.twitch.tv/${slug}`,
                vodArchiveUrl: `https://www.twitch.tv/${slug}/videos?filter=archives&sort=time`,
                channelKey,
                channelSlug: slug,
                channelName: slug,
                title: document.title.replace(/\s*-\s*Twitch$/i, '').trim() || slug,
                isLive: true
            };
            const cachedMeta = liveMetaCache.get(cKey);
            if (cachedMeta) applyLiveMetaToMedia(media, cachedMeta);
            return media;
        }
        return null;
    }

    function findPlayerContainer(video) {
        if (!video) return document.body;
        const vRect = video.getBoundingClientRect();
        let best = video.parentElement || document.body;
        let cur = video.parentElement;
        for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
            const r = cur.getBoundingClientRect();
            if (r.width >= 260 && r.height >= 160 && r.width <= vRect.width + 80 && r.height <= vRect.height + 80) best = cur;
            cur = cur.parentElement;
        }
        return best;
    }
    function isTwitchOrKickAdPlaying(platform, video) {
        if (video && Number.isFinite(video.duration) && video.duration > 0 && video.duration <= 180) return true;
        if (platform === 'twitch') {
            return Boolean(document.querySelector('[data-a-target="video-ad-label"], [data-test-selector="ad-banner-default-text"]'));
        }
        return false;
    }
    function readLiveClockSeconds(platform, video) {
        if (platform === 'twitch') {
            const sels = [
                '.live-time', 'span[data-a-target="stream-uptime"]', 'p[data-a-target="stream-uptime"]',
                'span[aria-label*="uptime"]', 'span[aria-label*="Directo"]', '[data-a-target="player-seekbar-current-time"]'
            ];
            for (const s of sels) {
                const node = document.querySelector(s);
                if (node) {
                    const sec = parseTimestamp(node.textContent || '');
                    if (sec !== null) return sec;
                }
            }
        }
        if (!video || isTwitchOrKickAdPlaying(platform, video)) return null;
        if (platform === 'kick' || platform === 'twitch') {
            const container = findPlayerContainer(video);
            if (!container) return null;
            const cRect = container.getBoundingClientRect();
            const candidates = container.querySelectorAll('span, div, p, time');
            for (let i = 0; i < candidates.length; i++) {
                const node = candidates[i];
                if (node.childElementCount > 0) continue;
                const txt = (node.textContent || '').trim();
                if (!txt || txt.length > 10 || txt.startsWith('-') || txt.startsWith('+')) continue;
                const sec = parseTimestamp(txt);
                if (sec === null) continue;
                const r = node.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.top >= cRect.top + cRect.height * 0.55) return sec;
            }
        }
        return null;
    }
    function getVideoPlaybackState(video) {
        if (!video) return { available: false };
        const isFiniteDur = Number.isFinite(video.duration) && video.duration > 0;
        let seekStart = 0;
        let seekEnd = isFiniteDur ? video.duration : 0;
        if (!isFiniteDur && video.seekable && video.seekable.length > 0) {
            seekStart = video.seekable.start(0);
            seekEnd = video.seekable.end(video.seekable.length - 1);
        }
        return {
            available: true,
            isLive: !isFiniteDur,
            seekStart,
            seekEnd,
            duration: isFiniteDur ? video.duration : seekEnd,
            currentTime: video.currentTime
        };
    }
    function checkLiveRestartFallback(media, clockSec) {
        if (!media || !media.isLive || media.liveStreamId || clockSec === null) return;
        const cKey = `${media.platform}:${media.channelKey}`;
        const prev = fallbackSessionState.get(cKey) || { seq: 1, lastClock: clockSec };
        if (prev.lastClock > 120 && clockSec < 45) {
            prev.seq += 1;
            media.key = `${media.platform}:live:${media.channelKey}:${getDateTag()}#s${prev.seq}`;
            liveOffsets.delete(media.key);
        }
        prev.lastClock = clockSec;
        fallbackSessionState.set(cKey, prev);
    }
    function syncLiveOffset(media, video, clockSec) {
        if (!media || !video || clockSec === null || isTwitchOrKickAdPlaying(media.platform, video)) return;
        checkLiveRestartFallback(media, clockSec);
        liveOffsets.set(media.key, clockSec - Math.floor(video.currentTime));
    }
    function captureMarkSeconds(media = currentMedia) {
        const platform = media?.platform || SITE_PLATFORM;
        const video = getActiveVideo(platform);
        if (media?.isLive && (platform === 'kick' || platform === 'twitch')) {
            const clockSec = readLiveClockSeconds(platform, video);
            if (clockSec !== null) {
                if (video) syncLiveOffset(media, video, clockSec);
                return clockSec;
            }
            if (media.streamStartMs) {
                return Math.max(0, Math.floor((Date.now() - media.streamStartMs) / 1000));
            }
            const off = liveOffsets.get(media.key);
            if (typeof off === 'number' && video && !isTwitchOrKickAdPlaying(platform, video)) {
                return Math.max(0, Math.floor(video.currentTime + off));
            }
            return video && !isTwitchOrKickAdPlaying(platform, video) ? Math.max(0, Math.floor(video.currentTime)) : 0;
        }
        const state = getVideoPlaybackState(video);
        return state.available ? Math.max(0, Math.floor(state.currentTime)) : 0;
    }
    function getEffectiveNowSeconds(media = currentMedia) {
        return captureMarkSeconds(media);
    }
    function seekToVod(seconds, allowInitialHashSeek = false) {
        if (IS_TIMETAGS_SITE && !allowInitialHashSeek) {
            const ctx = detectMediaContext();
            if (ctx?.isLive) return { ok: false, reason: 'Bloqueado en stream en vivo' };
        }
        const video = getActiveVideo(SITE_PLATFORM);
        const state = getVideoPlaybackState(video);
        if (!state.available) return { ok: false, reason: 'Sin reproductor' };
        if (!IS_TIMETAGS_SITE && state.isLive) return { ok: false, reason: 'Directo en vivo: Alt+I solo salta en YT/Kick/Twitch' };
        const targetSec = Math.max(0, Number(seconds) || 0);
        if (state.seekEnd > 0 && (targetSec < state.seekStart || targetSec > state.seekEnd + 5)) {
            return { ok: false, reason: `Fuera de rango (${formatTime(state.seekEnd)})` };
        }
        video.currentTime = state.seekEnd > 0 ? Math.min(targetSec, state.seekEnd) : targetSec;
        return { ok: true };
    }
    function parseTimestamp(str) {
        const match = /^(\d{1,3}:)?(\d{1,3}):(\d{2})$/.exec(String(str || '').trim());
        if (!match) return null;
        const hasHours = Boolean(match[1]);
        const h = hasHours ? parseInt(match[1], 10) : 0;
        const m = parseInt(match[2], 10);
        const s = parseInt(match[3], 10);
        if (s >= 60 || (hasHours && m >= 60)) return null;
        return h * 3600 + m * 60 + s;
    }
    function parseQuickJump(raw) {
        const clean = String(raw || '').trim().replace(/\s+/g, ' ');
        if (!clean) return { valid: false, empty: true, message: 'Escribí el destino y presioná Enter' };
        const hasSecSuffix = /s$/i.test(clean);
        const body = hasSecSuffix ? clean.slice(0, -1).trim() : clean;
        if (!body) return { valid: false, message: 'Formato inválido. Usá números y espacios.' };
        const parts = body.split(/[\s:]+/);
        if (parts.length > 3 || parts.some(p => !/^\d+$/.test(p))) {
            return { valid: false, message: 'Formato inválido. Usá números y espacios.' };
        }
        const nums = parts.map(p => parseInt(p, 10));
        let seconds = 0;
        if (hasSecSuffix) {
            if (nums.length === 1) seconds = nums[0];
            else if (nums.length === 2) {
                if (nums[1] >= 60) return { valid: false, message: 'Los segundos deben ser menores a 60.' };
                seconds = nums[0] * 60 + nums[1];
            } else {
                if (nums[1] >= 60 || nums[2] >= 60) return { valid: false, message: 'Minutos y segundos deben ser menores a 60.' };
                seconds = nums[0] * 3600 + nums[1] * 60 + nums[2];
            }
        } else {
            if (nums.length === 1) seconds = nums[0] * 60;
            else if (nums.length === 2) {
                if (nums[1] >= 60) return { valid: false, message: 'Los minutos deben ser menores a 60.' };
                seconds = nums[0] * 3600 + nums[1] * 60;
            } else {
                if (nums[1] >= 60 || nums[2] >= 60) return { valid: false, message: 'Minutos y segundos deben ser menores a 60.' };
                seconds = nums[0] * 3600 + nums[1] * 60 + nums[2];
            }
        }

        const video = getActiveVideo(SITE_PLATFORM);
        if (IS_TIMETAGS_SITE && currentMedia?.isLive) {
            const eff = getEffectiveNowSeconds();
            if (eff > 0 && seconds > eff + 15) {
                return { valid: false, seconds, message: `No existe: ${formatTime(seconds)} supera los ${formatTime(eff)}` };
            }
            return { valid: true, isLive: true, seconds, message: `→ Abrir VOD en ${formatTime(seconds)}` };
        }
        const state = getVideoPlaybackState(video);
        if (!state.available) return { valid: false, message: 'No se encontró reproductor.' };
        if (!IS_TIMETAGS_SITE && state.isLive) {
            return { valid: false, message: 'Directo en vivo: Alt+I solo interactúa con vivos de YT/Kick/Twitch' };
        }
        if (state.seekEnd > 0 && (seconds < state.seekStart || seconds > state.seekEnd)) {
            return { valid: false, seconds, message: `No existe: ${formatTime(seconds)} supera los ${formatTime(state.seekEnd)}` };
        }
        return { valid: true, isLive: false, seconds, message: `→ Saltar a ${formatTime(seconds)}` };
    }
    function processIncomingSeekHash() {
        const m = /#tt_seek=(\d+)/.exec(location.hash);
        if (!m) return false;
        hadIncomingSeekHash = true;
        const targetSec = parseInt(m[1], 10);
        try { history.replaceState(null, '', location.pathname + location.search); } catch { }
        let attempts = 0;
        const trySeek = () => {
            attempts++;
            const video = getActiveVideo(SITE_PLATFORM);
            const state = getVideoPlaybackState(video);
            if (state.available && video.readyState >= 1 && (state.seekEnd > 0 || !state.isLive)) {
                const res = seekToVod(targetSec, true);
                if (res.ok) {
                    showMiniToast(`⏱ Saltado a ${formatTime(targetSec)}`);
                    if (targetSec > 10) {
                        setTimeout(() => {
                            const v2 = getActiveVideo(SITE_PLATFORM);
                            if (v2 && Math.abs(v2.currentTime - targetSec) > 8 && v2.currentTime < 5) seekToVod(targetSec, true);
                        }, 550);
                    }
                    return;
                }
            }
            if (attempts < 30) setTimeout(trySeek, 400);
        };
        setTimeout(trySeek, 450);
        return true;
    }

    function ensureJumpCss() {
        if (jumpCssInjected) return;
        jumpCssInjected = true;
        GM_addStyle(`
            #tt-mini-toast{position:fixed;top:66px;right:16px;z-index:2147483645;background:rgba(24,24,27,.94);color:#f1f1f1;border:1px solid rgba(62,166,255,.45);border-radius:8px;padding:7px 12px;font-family:"Roboto","Segoe UI",Arial,sans-serif;font-size:12.5px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,.55);pointer-events:none}
            #tt-jump-overlay{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483646;display:none;align-items:flex-start;justify-content:center;padding-top:16vh;font-family:"Roboto","Segoe UI",Arial,sans-serif}
            #tt-jump-overlay.tt-jump-open{display:flex}
            .tt-jump-box{width:345px;max-width:calc(100vw - 24px);background:var(--yt-spec-raised-background,#212124);color:var(--yt-spec-text-primary,#f1f1f1);border:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.18));border-radius:12px;padding:15px;box-shadow:0 14px 40px rgba(0,0,0,.72);display:flex;flex-direction:column;gap:10px}
            .tt-jump-title{font-size:13.5px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
            .tt-jump-kbd{font-size:11px;color:var(--yt-spec-text-secondary,#aaa);font-family:monospace;font-weight:400}
            .tt-jump-input{width:100%;box-sizing:border-box;background:var(--yt-spec-base-background,#121214);color:var(--yt-spec-text-primary,#fff);border:1px solid rgba(62,166,255,.55);border-radius:8px;padding:10px 12px;font-size:17px;font-family:monospace;outline:none}
            .tt-jump-input:focus{border-color:#3ea6ff}
            .tt-jump-clock{font-size:15.5px;font-weight:700;font-family:monospace;color:#3ea6ff;background:rgba(62,166,255,.12);border:1px solid rgba(62,166,255,.28);border-radius:8px;padding:7px 10px;text-align:center}
            .tt-jump-preview{font-size:13.5px;font-weight:600;min-height:18px;color:#65b8ff;text-align:center}
            .tt-jump-preview.tt-jump-err{color:#ff6b6b}
            .tt-jump-help{font-size:11px;color:var(--yt-spec-text-secondary,#999);line-height:1.4;text-align:center}
        `);
    }
    function ensurePanelCss() {
        ensureJumpCss();
        if (panelCssInjected) return;
        panelCssInjected = true;
        GM_addStyle(`
            #tt-lite-panel{font-family:"Roboto","Segoe UI",Arial,sans-serif;background:var(--yt-spec-raised-background,#18181b);color:var(--yt-spec-text-primary,#f1f1f1);border:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.14));border-radius:12px;margin-bottom:12px;overflow:hidden;box-sizing:border-box;font-size:13px;line-height:1.35;text-align:left}
            #tt-lite-panel.tt-floating{position:fixed;top:66px;right:16px;width:365px;max-width:calc(100vw - 32px);max-height:calc(100vh - 82px);z-index:2147483640;box-shadow:0 12px 34px rgba(0,0,0,.72);margin-bottom:0;display:flex;flex-direction:column}
            #tt-lite-panel *,#tt-lite-panel *::before,#tt-lite-panel *::after{box-sizing:border-box}
            .tt-header{display:flex;align-items:center;justify-content:space-between;padding:7px 10px;background:var(--yt-spec-badge-chip-background,rgba(255,255,255,.05));border-bottom:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.1));gap:6px;user-select:none;flex-shrink:0}
            .tt-title-wrap{display:flex;align-items:center;gap:6px;min-width:0;cursor:pointer;flex:1}
            .tt-title-text{font-weight:600;font-size:13px;white-space:nowrap}
            .tt-vid-id{color:var(--yt-spec-text-secondary,#aaa);font-size:11px;font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .tt-header-actions{display:flex;align-items:center;gap:2px;flex-shrink:0}
            .tt-icon-btn{background:transparent;border:none;color:var(--yt-spec-text-secondary,#aaa);cursor:pointer;width:27px;height:27px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;padding:0;transition:background .15s,color .15s}
            .tt-icon-btn:hover{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.12));color:var(--yt-spec-text-primary,#fff)}
            .tt-icon-btn.tt-active{color:#3ea6ff}
            .tt-tabs{display:flex;align-items:center;gap:4px;padding:4px 10px 0;border-bottom:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.1));flex-shrink:0}
            .tt-tab{background:transparent;border:none;border-bottom:2px solid transparent;color:var(--yt-spec-text-secondary,#aaa);font-size:11px;font-weight:600;letter-spacing:.4px;padding:7px 9px;cursor:pointer;transition:color .15s,border-color .15s}
            .tt-tab:hover{color:var(--yt-spec-text-primary,#fff)}
            .tt-tab.tt-tab-active{color:var(--yt-spec-text-primary,#fff);border-bottom-color:#ff4e45}
            .tt-body{max-height:295px;min-height:115px;overflow-y:auto;padding:6px 5px;flex:1 1 auto}
            .tt-body::-webkit-scrollbar{width:6px}
            .tt-body::-webkit-scrollbar-thumb{background:rgba(144,144,144,.4);border-radius:3px}
            .tt-empty{color:var(--yt-spec-text-secondary,#888);text-align:center;padding:22px 14px;font-size:12px;line-height:1.5;white-space:pre-line}
            .tt-link-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:2px 4px 6px;padding:6px 8px;border-radius:7px;background:rgba(62,166,255,.12);border:1px solid rgba(62,166,255,.32);font-size:12px;color:var(--yt-spec-text-primary,#f1f1f1);cursor:pointer;width:calc(100% - 8px);text-align:left}
            .tt-link-banner:hover{background:rgba(62,166,255,.22)}
            .tt-link-banner-plus{color:#3ea6ff;font-weight:700;font-family:monospace;flex-shrink:0}
            .tt-link-banner-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .tt-row{display:flex;align-items:center;gap:6px;padding:4px 7px;border-radius:6px;transition:background .12s;border-left:2px solid transparent}
            .tt-row:hover{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.06))}
            .tt-row.tt-row-selected{background:rgba(62,166,255,.11);border-left-color:#3ea6ff}
            .tt-row.tt-row-playing{border-left-color:#ff4e45}
            .tt-time-btn{background:rgba(62,166,255,.15);color:#3ea6ff;border:none;border-radius:4px;padding:2px 6px;font-family:monospace;font-size:12px;font-weight:600;cursor:pointer;flex-shrink:0;min-width:46px;text-align:center}
            .tt-time-btn:hover{background:rgba(62,166,255,.28)}
            .tt-desc-input{flex:1;min-width:0;background:transparent;border:1px solid transparent;border-radius:4px;color:var(--yt-spec-text-primary,#f1f1f1);font-size:12.5px;padding:3px 5px;outline:none}
            .tt-desc-input:focus{background:var(--yt-spec-base-background,#0f0f0f);border-color:rgba(62,166,255,.6)}
            .tt-desc-input::placeholder{color:var(--yt-spec-text-secondary,#777)}
            .tt-comment-text{flex:1;min-width:0;font-size:12px;color:var(--yt-spec-text-primary,#e5e5e5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .tt-comment-author{color:var(--yt-spec-text-secondary,#999);font-size:11px;margin-right:4px}
            .tt-row-controls{display:flex;align-items:center;gap:2px;opacity:0;transition:opacity .12s;flex-shrink:0}
            .tt-row:hover .tt-row-controls,.tt-row.tt-row-selected .tt-row-controls,.tt-row:focus-within .tt-row-controls{opacity:1}
            .tt-mini-btn{background:transparent;border:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.16));color:var(--yt-spec-text-secondary,#bbb);border-radius:4px;font-size:10.5px;padding:1px 5px;cursor:pointer;line-height:1.4}
            .tt-mini-btn:hover{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.12));color:var(--yt-spec-text-primary,#fff)}
            .tt-mini-btn.tt-del:hover{border-color:#ff4e45;color:#ff4e45}
            .tt-m-ch-wrap{margin-bottom:3px}
            .tt-m-card{display:flex;align-items:center;justify-content:space-between;width:100%;background:transparent;border:1px solid transparent;color:var(--yt-spec-text-primary,#f1f1f1);padding:7px 9px;border-radius:7px;cursor:pointer;text-align:left;font-size:12.5px}
            .tt-m-card:hover{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.07))}
            .tt-m-card.tt-m-card-open{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.08)}
            .tt-m-left{display:flex;align-items:center;gap:8px;min-width:0}
            .tt-m-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
            .tt-m-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .tt-m-right{display:flex;align-items:center;gap:6px;flex-shrink:0}
            .tt-m-count{font-size:11px;color:var(--yt-spec-text-secondary,#999);background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.07));padding:2px 7px;border-radius:10px;flex-shrink:0}
            .tt-m-ch-body{padding:2px 0 4px 10px}
            .tt-m-month-hdr{display:flex;align-items:center;justify-content:space-between;width:100%;background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.05));border:none;color:var(--yt-spec-text-primary,#f1f1f1);padding:5px 9px;border-radius:6px;cursor:pointer;font-size:11.5px;font-weight:600;margin:3px 0}
            .tt-m-month-hdr.tt-m-current{border-left:2px solid #3ea6ff}
            .tt-m-month-hdr:hover{background:rgba(255,255,255,.1)}
            .tt-m-video{margin:4px 0 6px 6px;padding-left:8px;border-left:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.14))}
            .tt-m-video-hdr{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 4px;font-size:11.5px}
            .tt-m-video-title{font-weight:600;color:var(--yt-spec-text-primary,#e5e5e5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
            .tt-m-badge{font-size:10px;color:var(--yt-spec-text-secondary,#aaa);flex-shrink:0}
            .tt-m-vodlink{font-size:10px;color:#3ea6ff;text-decoration:none;border:1px solid rgba(62,166,255,.35);border-radius:4px;padding:0 4px;flex-shrink:0;cursor:pointer;background:transparent}
            .tt-m-vodlink:hover{background:rgba(62,166,255,.15)}
            .tt-m-tag-row{display:flex;align-items:center;gap:6px;padding:2px 4px;border-radius:5px;cursor:pointer}
            .tt-m-tag-row:hover{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.06))}
            .tt-m-tag-txt{font-size:12px;color:var(--yt-spec-text-secondary,#ccc);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
            .tt-footer{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;border-top:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.1));background:var(--yt-spec-badge-chip-background,rgba(255,255,255,.03));flex-shrink:0}
            .tt-footer-left,.tt-footer-right{display:flex;align-items:center;gap:4px}
            .tt-toast{font-size:11px;color:#3ea6ff;opacity:0;transition:opacity .2s;margin-left:6px}
            .tt-toast.tt-show{opacity:1}
            .tt-drawer{padding:8px 10px;border-top:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.1));background:var(--yt-spec-base-background,#111);display:none;flex-direction:column;gap:8px;flex-shrink:0}
            .tt-drawer.tt-open{display:flex}
            .tt-textarea{width:100%;min-height:72px;background:var(--yt-spec-raised-background,#181818);color:var(--yt-spec-text-primary,#f1f1f1);border:1px solid var(--yt-spec-10-percent-layer,rgba(255,255,255,.18));border-radius:6px;padding:6px;font-family:monospace;font-size:11.5px;resize:vertical;outline:none}
            .tt-btn-row{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
            .tt-btn{background:var(--yt-spec-10-percent-layer,rgba(255,255,255,.1));color:var(--yt-spec-text-primary,#f1f1f1);border:none;border-radius:6px;padding:5px 10px;font-size:11.5px;font-weight:500;cursor:pointer}
            .tt-btn:hover{background:rgba(255,255,255,.2)}
            .tt-btn-primary{background:#3ea6ff;color:#0f0f0f}
            .tt-btn-primary:hover{background:#65b8ff}
            .tt-setting-item{display:flex;align-items:center;justify-content:space-between;font-size:12px;gap:8px;cursor:pointer}
            .tt-hint{font-size:11px;color:var(--yt-spec-text-secondary,#999);line-height:1.4}
            #tt-lite-panel.tt-collapsed .tt-tabs,#tt-lite-panel.tt-collapsed .tt-body,#tt-lite-panel.tt-collapsed .tt-footer,#tt-lite-panel.tt-collapsed .tt-drawer{display:none !important}
        `);
    }
    function showToast(msg) {
        if (!toastEl) return;
        toastEl.textContent = msg;
        toastEl.classList.add('tt-show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove('tt-show'), 2200);
    }
    function showMiniToast(msg) {
        ensureJumpCss();
        if (!miniToastEl) miniToastEl = el('div', { id: 'tt-mini-toast' });
        miniToastEl.textContent = msg;
        if (!miniToastEl.parentElement) document.body.appendChild(miniToastEl);
        clearTimeout(miniToastTimer);
        miniToastTimer = setTimeout(() => {
            if (miniToastEl?.parentElement) miniToastEl.remove();
        }, 2100);
    }
    function scanCommentsForTimestamps() {
        if (!currentMedia || currentMedia.platform !== 'youtube') return;
        const found = [];
        const seen = new Set();
        const commentNodes = document.querySelectorAll('ytd-comment-view-model, ytd-comment-renderer');
        for (let i = 0; i < commentNodes.length; i++) {
            const node = commentNodes[i];
            const contentEl = node.querySelector('#content-text');
            if (!contentEl) continue;
            const author = (node.querySelector('#author-text, a#author-text')?.textContent || '').trim();
            const rawText = (contentEl.innerText || contentEl.textContent || '').trim();
            if (!rawText) continue;
            for (const line of rawText.split(/\r?\n/)) {
                const match = /(?:^|\s|\[|\()((?:\d{1,2}:)?\d{1,3}:\d{2})(?:\]|\))?(?:\s*[-–—:|]?\s*(.*))?/.exec(line);
                if (!match) continue;
                const seconds = parseTimestamp(match[1]);
                if (seconds === null) continue;
                const label = (match[2] || '').trim() || line.slice(0, match.index).trim() || '(Sin descripción)';
                const key = `${seconds}|${label.toLowerCase()}`;
                if (seen.has(key)) continue;
                seen.add(key);
                found.push({ time: seconds, text: label.slice(0, 140), author });
            }
        }
        found.sort((a, b) => a.time - b.time);
        commentTagsCache = found;
        commentsScannedForKey = currentMedia.key;
        updateTabCounts();
        if (activeTab === 'comments') renderBody();
    }

    function getCurrentMomentMeta() {
        if (!currentMedia) return null;
        const currentEntry = findVideoEntry(currentMedia.key, currentMedia.liveStreamId);
        if (currentEntry) {
            return {
                platform: currentEntry.platformKey,
                channelKey: currentEntry.channelKey,
                channelName: currentEntry.channel?.name || currentMedia.channelName,
                channelSlug: currentMedia.channelSlug || currentMedia.channelName,
                key: currentEntry.videoKey,
                url: currentEntry.video.url,
                title: currentEntry.video.title || currentMedia.title,
                isLive: Boolean(currentEntry.video.isLive),
                vodKey: currentEntry.video.vodKey || null,
                liveKey: currentEntry.video.liveKey || null,
                liveKeys: currentEntry.video.liveKeys || null,
                liveStreamId: currentEntry.video.liveStreamId || currentMedia.liveStreamId || null,
                streamStartMs: currentEntry.video.streamStartMs || currentMedia.streamStartMs || null
            };
        }
        if (currentMedia.liveVodMeta) {
            return {
                platform: currentMedia.platform,
                channelKey: currentMedia.channelKey,
                channelName: currentMedia.channelName,
                channelSlug: currentMedia.channelSlug || currentMedia.channelName,
                key: currentMedia.liveVodMeta.key,
                vodKey: currentMedia.liveVodMeta.key,
                url: currentMedia.liveVodMeta.url,
                title: currentMedia.liveVodMeta.title || currentMedia.title,
                isLive: false,
                wasLive: true
            };
        }
        return {
            platform: currentMedia.platform,
            channelKey: currentMedia.channelKey,
            channelName: currentMedia.channelName,
            channelSlug: currentMedia.channelSlug || currentMedia.channelName,
            key: currentMedia.key,
            url: currentMedia.url,
            title: currentMedia.title,
            isLive: Boolean(currentMedia.isLive),
            vodKey: null,
            liveStreamId: currentMedia.liveStreamId || null,
            streamStartMs: currentMedia.streamStartMs || null
        };
    }

    function isJumpModalOpen() {
        return Boolean(jumpOverlayEl && jumpOverlayEl.classList.contains('tt-jump-open'));
    }
    function refreshJumpClock() {
        if (!jumpClockEl) return;
        const video = getActiveVideo(SITE_PLATFORM);
        if (IS_TIMETAGS_SITE && currentMedia?.isLive) {
            const eff = getEffectiveNowSeconds();
            jumpClockEl.textContent = eff > 0 ? `EN VIVO · Actual: ${formatTime(eff)} (abrirá VOD)` : 'EN VIVO (abrirá VOD)';
            return;
        }
        const state = getVideoPlaybackState(video);
        if (!state.available) {
            jumpClockEl.textContent = 'Sin reproductor activo';
            return;
        }
        if (!IS_TIMETAGS_SITE && state.isLive) {
            jumpClockEl.textContent = 'EN VIVO (sin interacción en esta web)';
            return;
        }
        jumpClockEl.textContent = `Actual: ${formatTime(state.currentTime)}  /  Total: ${formatTime(state.duration)}`;
    }
    function openJumpModal() {
        ensureJumpCss();
        currentMedia = IS_TIMETAGS_SITE ? detectMediaContext() : null;
        if (currentMedia?.isLive) ensureLiveMeta(currentMedia, 0);
        const video = getActiveVideo(SITE_PLATFORM);
        if (!video && !currentMedia?.isLive) {
            showMiniToast('No hay reproductor activo aquí');
            return;
        }
        if (!IS_TIMETAGS_SITE && video && (!Number.isFinite(video.duration) || video.duration <= 0)) {
            showMiniToast('Directo en vivo: Alt+I solo interactúa con vivos de YT/Kick/Twitch');
            return;
        }
        if (!jumpOverlayEl) {
            jumpInputEl = el('input', {
                className: 'tt-jump-input',
                type: 'text',
                placeholder: 'Ej: 1 33  |  4 44s  |  25  |  45s'
            });
            jumpClockEl = el('div', { className: 'tt-jump-clock' });
            jumpPreviewEl = el('div', { className: 'tt-jump-preview' });
            const updatePreview = () => {
                const res = parseQuickJump(jumpInputEl.value);
                jumpPreviewEl.textContent = res.message;
                jumpPreviewEl.classList.toggle('tt-jump-err', !res.valid && !res.empty);
                return res;
            };
            jumpInputEl.addEventListener('input', updatePreview);
            jumpInputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' || e.keyCode === 27) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    closeJumpModal();
                    return;
                }
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    const res = updatePreview();
                    if (res.valid) {
                        closeJumpModal();
                        if (res.isLive && IS_TIMETAGS_SITE) {
                            const meta = getCurrentMomentMeta();
                            if (meta) {
                                openMoment(meta, res.seconds, {
                                    background: false,
                                    allowCurrentTabSeek: false,
                                    feedbackFn: showMiniToast
                                });
                            }
                        } else {
                            const r = seekToVod(res.seconds);
                            if (!r.ok) showMiniToast(`⚠ ${r.reason}`);
                        }
                    }
                }
            });
            jumpInputEl.addEventListener('keyup', (e) => {
                if ((e.key === 'Escape' || e.keyCode === 27) && isJumpModalOpen()) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeJumpModal();
                }
            });
            const box = el('div', { className: 'tt-jump-box', onclick: (e) => e.stopPropagation() }, [
                el('div', { className: 'tt-jump-title' }, [
                    el('span', { textContent: 'Ir al tiempo exacto' }),
                    el('span', { className: 'tt-jump-kbd', textContent: 'Esc para cerrar' })
                ]),
                jumpInputEl,
                jumpClockEl,
                jumpPreviewEl,
                el('div', { className: 'tt-jump-help', textContent: '"1 33" = 1h 33m  ·  "4 44s" = 4m 44s  ·  "25" = 25m  ·  "45s" = 45s' })
            ]);
            jumpOverlayEl = el('div', { id: 'tt-jump-overlay', onclick: closeJumpModal }, [box]);
            document.body.appendChild(jumpOverlayEl);
        }
        jumpInputEl.value = '';
        refreshJumpClock();
        clearInterval(jumpClockTimer);
        jumpClockTimer = setInterval(refreshJumpClock, 1000);
        const res = parseQuickJump('');
        jumpPreviewEl.textContent = res.message;
        jumpPreviewEl.classList.remove('tt-jump-err');
        jumpOverlayEl.classList.add('tt-jump-open');
        requestAnimationFrame(() => jumpInputEl.focus());
    }
    function closeJumpModal() {
        clearInterval(jumpClockTimer);
        jumpClockTimer = null;
        if (!jumpOverlayEl) return;
        jumpOverlayEl.classList.remove('tt-jump-open');
        jumpInputEl?.blur();
    }

    function shouldFloat() {
        return SITE_PLATFORM !== 'youtube' || getConfig().ytFloating;
    }
    function buildPanel() {
        if (rootEl) return rootEl;
        ensurePanelCss();
        const cfg = getConfig();
        const tagSvg = svgIcon('M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z', '#ff4e45', 15);
        const expandSvg = svgIcon('M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z', 'currentColor', 15);
        const floatSvg = svgIcon('M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z', 'currentColor', 15);
        const gearSvg = svgIcon('M19.14 12.94c.04-.31.06-.63.06-.94 0-.31-.02-.63-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.48.48 0 0 0 .12.61l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.57 1.62.94l.36 2.54c.05.24.26.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z', 'currentColor', 15);
        const addSvg = svgIcon('M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z', 'currentColor', 18);
        const bulkSvg = svgIcon('M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z', 'currentColor', 17);
        const jumpSvg = svgIcon('M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z', 'currentColor', 15);
        const copySvg = svgIcon('M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z', 'currentColor', 15);
        const refreshSvg = svgIcon('M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z', 'currentColor', 15);

        videoIdBadgeEl = el('span', { className: 'tt-vid-id' });
        const expandBtn = el('button', { className: 'tt-icon-btn', title: 'Expandir biblioteca completa', onclick: openExpandedTab }, [expandSvg]);
        floatBtnEl = el('button', { className: 'tt-icon-btn', title: 'Flotante (Alt+U en YouTube)', onclick: toggleYouTubeFloating }, [floatSvg]);
        const collapseBtn = el('button', {
            className: 'tt-icon-btn',
            title: 'Contraer / Expandir',
            textContent: cfg.collapsed ? '▸' : '▾',
            onclick: () => {
                cfg.collapsed = !cfg.collapsed;
                saveConfig();
                rootEl.classList.toggle('tt-collapsed', cfg.collapsed);
                collapseBtn.textContent = cfg.collapsed ? '▸' : '▾';
                if (!cfg.collapsed) highlightPlayingTag(true);
            }
        });
        const closeBtn = el('button', { className: 'tt-icon-btn', title: 'Ocultar y liberar RAM (Alt+T)', textContent: '×', style: 'font-size:17px;', onclick: () => setPanelOpen(false) });
        const settingsBtn = el('button', {
            className: 'tt-icon-btn',
            title: 'Opciones y Backup',
            onclick: () => { bulkBoxWrap.classList.remove('tt-open'); settingsWrap.classList.toggle('tt-open'); }
        }, [gearSvg]);

        const header = el('div', { className: 'tt-header' }, [
            el('div', { className: 'tt-title-wrap', onclick: () => collapseBtn.click() }, [tagSvg, el('span', { className: 'tt-title-text', textContent: 'TimeTags' }), videoIdBadgeEl]),
            el('div', { className: 'tt-header-actions' }, [expandBtn, floatBtnEl, settingsBtn, collapseBtn, closeBtn])
        ]);

        tabMineBtn = el('button', { className: 'tt-tab tt-tab-active', textContent: 'MINE (0)', onclick: () => switchTab('mine') });
        tabCommentsBtn = el('button', { className: 'tt-tab', textContent: 'COMMENTS', onclick: () => { switchTab('comments'); scanCommentsForTimestamps(); } });
        tabMomentsBtn = el('button', { className: 'tt-tab', textContent: 'MOMENTS', onclick: () => { momentsExpandedChannel = undefined; switchTab('moments'); } });
        tabRefreshBtn = el('button', { className: 'tt-icon-btn', title: 'Leer timestamps de comentarios', onclick: () => { scanCommentsForTimestamps(); showToast('Comentarios leídos'); } }, [refreshSvg]);

        const tabsBar = el('div', { className: 'tt-tabs' }, [tabMineBtn, tabCommentsBtn, tabMomentsBtn, el('div', { style: 'margin-left:auto;' }, [tabRefreshBtn])]);
        bodyListEl = el('div', { className: 'tt-body' });
        toastEl = el('span', { className: 'tt-toast' });
        const footer = el('div', { className: 'tt-footer' }, [
            el('div', { className: 'tt-footer-left' }, [
                el('button', { className: 'tt-icon-btn', title: 'Agregar marca actual (Tecla: a)', onclick: () => addCurrentTimestamp(true) }, [addSvg]),
                el('button', {
                    className: 'tt-icon-btn',
                    title: 'Pegar lista de timestamps',
                    onclick: () => {
                        settingsWrap.classList.remove('tt-open');
                        bulkBoxWrap.classList.toggle('tt-open');
                        if (bulkBoxWrap.classList.contains('tt-open')) bulkTextarea.focus();
                    }
                }, [bulkSvg]),
                el('button', { className: 'tt-icon-btn', title: 'Ir a minuto exacto (Alt+I)', onclick: openJumpModal }, [jumpSvg]),
                toastEl
            ]),
            el('div', { className: 'tt-footer-right' }, [
                el('button', { className: 'tt-icon-btn', title: 'Copiar marcas del video actual', onclick: copyCurrentVideoTags }, [copySvg])
            ])
        ]);

        bulkTextarea = el('textarea', { className: 'tt-textarea', placeholder: 'Pegá una lista (una por línea):\n00:15 Introducción\n01:45 Tema principal' });
        bulkBoxWrap = el('div', { className: 'tt-drawer' }, [
            bulkTextarea,
            el('div', { className: 'tt-btn-row' }, [
                el('button', { className: 'tt-btn', textContent: 'Cancelar', onclick: () => bulkBoxWrap.classList.remove('tt-open') }),
                el('button', { className: 'tt-btn tt-btn-primary', textContent: 'Importar', onclick: importBulkText })
            ])
        ]);

        const shortcutsChk = el('input', { type: 'checkbox' });
        shortcutsChk.checked = cfg.shortcuts;
        shortcutsChk.addEventListener('change', () => { cfg.shortcuts = shortcutsChk.checked; saveConfig(); });

        const autoResumeChk = el('input', { type: 'checkbox' });
        autoResumeChk.checked = cfg.autoResume !== false;
        autoResumeChk.addEventListener('change', () => { cfg.autoResume = autoResumeChk.checked; saveConfig(); });

        const includeUrlChk = el('input', { type: 'checkbox' });
        includeUrlChk.checked = cfg.includeUrlOnCopy;
        includeUrlChk.addEventListener('change', () => { cfg.includeUrlOnCopy = includeUrlChk.checked; saveConfig(); });

        floatingChkEl = el('input', { type: 'checkbox' });
        floatingChkEl.checked = cfg.ytFloating;
        floatingChkEl.addEventListener('change', () => { cfg.ytFloating = floatingChkEl.checked; saveConfig(); placePanel(); });

        const jsonImportInput = el('input', {
            type: 'file',
            accept: 'application/json',
            style: 'display:none;',
            onchange: (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => {
                    try {
                        importBackupObject(JSON.parse(String(reader.result || '{}')));
                        archiveExpiredMoments();
                        renderBody();
                        updateTabCounts();
                        showToast('Backup importado');
                    } catch { showToast('Error: JSON inválido'); }
                };
                reader.readAsText(file);
                jsonImportInput.value = '';
            }
        });
        settingsWrap = el('div', { className: 'tt-drawer' }, [
            el('label', { className: 'tt-setting-item' }, [el('span', { textContent: 'Atajos: a, Alt+`/+ (±1s), Alt+I/U/T' }), shortcutsChk]),
            el('label', { className: 'tt-setting-item' }, [el('span', { textContent: 'Recordar último minuto (auto-reanudar)' }), autoResumeChk]),
            el('label', { className: 'tt-setting-item' }, [el('span', { textContent: 'Incluir URL al copiar' }), includeUrlChk]),
            el('label', { className: 'tt-setting-item' }, [el('span', { textContent: 'Flotante en YouTube (Alt+U)' }), floatingChkEl]),
            el('div', { className: 'tt-hint', textContent: 'Arranca oculto para ahorrar RAM · Alt+T abre/cierra.' }),
            el('div', { className: 'tt-btn-row' }, [
                jsonImportInput,
                el('button', { className: 'tt-btn', textContent: 'Importar JSON', onclick: () => jsonImportInput.click() }),
                el('button', { className: 'tt-btn', textContent: 'Backup JSON', onclick: () => exportAllJson(showToast) }),
                el('button', {
                    className: 'tt-btn',
                    style: 'color:#ff6b6b;',
                    textContent: 'Limpiar video',
                    onclick: () => {
                        if (!currentMedia) return;
                        if (confirm('¿Borrar las marcas de este video?')) {
                            saveTagsForMedia(currentMedia, [], true);
                            selectedTagId = null;
                            renderBody();
                            updateTabCounts();
                        }
                    }
                })
            ])
        ]);

        rootEl = el('div', { id: 'tt-lite-panel', className: cfg.collapsed ? 'tt-collapsed' : '' }, [
            header, tabsBar, bodyListEl, bulkBoxWrap, settingsWrap, footer
        ]);
        return rootEl;
    }
    function destroyPanel() {
        syncVideoListener(false);
        if (rootEl?.parentElement) rootEl.remove();
        rootEl = null;
        videoIdBadgeEl = null;
        tabMineBtn = null;
        tabCommentsBtn = null;
        tabMomentsBtn = null;
        tabRefreshBtn = null;
        bodyListEl = null;
        bulkBoxWrap = null;
        bulkTextarea = null;
        settingsWrap = null;
        floatBtnEl = null;
        floatingChkEl = null;
        toastEl = null;
        lastPlayingRowId = null;
        commentTagsCache = [];
        commentsScannedForKey = null;
    }
    function switchTab(tab) {
        activeTab = tab;
        if (!rootEl) return;
        tabMineBtn.classList.toggle('tt-tab-active', tab === 'mine');
        tabCommentsBtn.classList.toggle('tt-tab-active', tab === 'comments');
        tabMomentsBtn.classList.toggle('tt-tab-active', tab === 'moments');
        renderBody();
    }
    function toggleYouTubeFloating() {
        if (SITE_PLATFORM !== 'youtube') {
            showToast('En esta plataforma siempre flota');
            return;
        }
        const cfg = getConfig();
        cfg.ytFloating = !cfg.ytFloating;
        saveConfig();
        if (!isPanelOpen) setPanelOpen(true);
        else placePanel();
    }
    function placePanel() {
        if (!isPanelOpen) return;
        const panel = buildPanel();
        const cfg = getConfig();
        const floating = shouldFloat();
        if (floatBtnEl) {
            floatBtnEl.style.display = SITE_PLATFORM === 'youtube' ? 'inline-flex' : 'none';
            floatBtnEl.classList.toggle('tt-active', cfg.ytFloating);
        }
        if (floatingChkEl) floatingChkEl.checked = cfg.ytFloating;
        if (tabCommentsBtn) {
            const showComments = SITE_PLATFORM === 'youtube' && Boolean(currentMedia);
            tabCommentsBtn.style.display = showComments ? '' : 'none';
            tabRefreshBtn.style.display = showComments ? '' : 'none';
            if (!showComments && activeTab === 'comments') activeTab = 'mine';
        }
        if (floating) {
            panel.classList.add('tt-floating');
            if (panel.parentElement !== document.body) document.body.appendChild(panel);
            return;
        }
        panel.classList.remove('tt-floating');
        const related = document.querySelector('ytd-watch-flexy #secondary #related, ytd-watch-flexy #secondary ytd-watch-next-secondary-results-renderer');
        if (related?.parentElement) {
            if (panel.nextElementSibling !== related) related.parentElement.insertBefore(panel, related);
            return;
        }
        const secondaryInner = document.querySelector('ytd-watch-flexy #secondary-inner');
        if (secondaryInner) {
            if (panel.parentElement !== secondaryInner) secondaryInner.prepend(panel);
            return;
        }
        panel.classList.add('tt-floating');
        document.body.appendChild(panel);
    }
    function setPanelOpen(open) {
        isPanelOpen = open;
        if (!open) {
            destroyPanel();
            return;
        }
        getStore();
        const prevKey = currentMedia?.key;
        currentMedia = detectMediaContext();
        if (currentMedia?.key !== prevKey) {
            selectedTagId = null;
            commentTagsCache = [];
            commentsScannedForKey = null;
        }
        if (currentMedia?.isLive) ensureLiveMeta(currentMedia, 0);
        else if (currentMedia?.vodId) tryAutoLinkCurrentVod(currentMedia);
        if (!currentMedia && activeTab !== 'moments') activeTab = 'moments';
        if (activeTab === 'moments') momentsExpandedChannel = undefined;
        buildPanel();
        videoIdBadgeEl.textContent = currentMedia ? `(${currentMedia.shortId})` : '(MOMENTS)';
        placePanel();
        switchTab(activeTab);
        updateTabCounts();
        syncVideoListener(Boolean(currentMedia));
    }

    async function addCurrentTimestamp(focusInput = true) {
        getStore();
        currentMedia = detectMediaContext();
        if (!currentMedia) {
            showMiniToast('Abrí un video o directo para marcar');
            return;
        }
        if (currentMedia.platform === 'youtube' && document.querySelector('#movie_player.ad-showing')) {
            showMiniToast('Anuncio en reproducción: esperá a que termine para marcar');
            return;
        }
        if (currentMedia.isLive && (currentMedia.platform === 'kick' || currentMedia.platform === 'twitch')) {
            if (!currentMedia.streamStartMs) await ensureLiveMeta(currentMedia, 1500);
            else ensureLiveMeta(currentMedia, 0);
            const cKey = `${currentMedia.platform}:${currentMedia.channelKey}`;
            if (offlineLiveChannels.has(cKey)) {
                const vid = getActiveVideo(currentMedia.platform);
                const clock = readLiveClockSeconds(currentMedia.platform, vid);
                if (clock === null && (!vid || vid.paused || vid.ended || vid.readyState === 0)) {
                    queueChannelAutoCheck(currentMedia.platform, currentMedia.channelKey);
                    showMiniToast('El directo terminó: marca no guardada');
                    return;
                }
            }
        } else if (currentMedia.vodId) {
            tryAutoLinkCurrentVod(currentMedia);
        }

        const sec = captureMarkSeconds();
        const tags = [...getCurrentTags()];
        const newTag = { id: makeId(), time: sec, text: '', createdAt: Date.now() };
        tags.push(newTag);
        saveTagsForMedia(currentMedia, tags, true);
        selectedTagId = newTag.id;

        if (!isPanelOpen) {
            showMiniToast(`✓ ${formatTime(sec)} guardado (${currentMedia.channelName})`);
            return;
        }
        if (activeTab !== 'mine') switchTab('mine');
        else renderBody(focusInput ? newTag.id : null);
        updateTabCounts();
    }
    function resolveTargetTagId() {
        const tags = getCurrentTags();
        if (!tags.length) return null;
        if (selectedTagId && tags.some(t => t.id === selectedTagId)) return selectedTagId;
        if (lastPlayingRowId && tags.some(t => t.id === lastPlayingRowId)) return lastPlayingRowId;
        return tags[tags.length - 1].id;
    }
    function nudgeTag(tagId, deltaSec) {
        if (!currentMedia) currentMedia = detectMediaContext();
        if (!currentMedia) return;
        const targetId = tagId || resolveTargetTagId();
        if (!targetId) return;
        const tags = [...getCurrentTags()];
        const item = tags.find(t => t.id === targetId);
        if (!item) return;
        item.time = Math.max(0, item.time + deltaSec);
        saveTagsForMedia(currentMedia, tags, true);
        selectedTagId = targetId;

        if (currentMedia.isLive) {
            if (isPanelOpen && activeTab === 'mine') { renderBody(); showToast(formatTime(item.time)); }
            else showMiniToast(`⏱ ${formatTime(item.time)}`);
            return;
        }
        const r = seekToVod(item.time);
        if (isPanelOpen && activeTab === 'mine') {
            renderBody();
            showToast(r.ok ? formatTime(item.time) : `${formatTime(item.time)} (${r.reason})`);
        } else {
            showMiniToast(`⏱ ${formatTime(item.time)}`);
        }
    }
    function deleteTag(tagId) {
        if (!currentMedia) return;
        saveTagsForMedia(currentMedia, getCurrentTags().filter(t => t.id !== tagId), true);
        if (selectedTagId === tagId) selectedTagId = null;
        renderBody();
        updateTabCounts();
    }
    function copyCurrentVideoTags() {
        if (!currentMedia) return;
        const tags = getCurrentTags();
        if (!tags.length) { showToast('No hay marcas'); return; }
        const lines = tags.map(t => `${formatTime(t.time)} ${t.text}`.trim());
        const entry = findVideoEntry(currentMedia.key, currentMedia.liveStreamId);
        if (getConfig().includeUrlOnCopy) lines.push(entry?.video?.url || currentMedia.url);
        if (copyText(lines.join('\n'))) showToast(`Copiadas (${tags.length})`);
    }
    function importBulkText() {
        if (!currentMedia) return;
        const raw = bulkTextarea.value.trim();
        if (!raw) { bulkBoxWrap.classList.remove('tt-open'); return; }
        const tags = [...getCurrentTags()];
        let added = 0;
        const now = Date.now();
        for (const line of raw.split(/\r?\n/)) {
            const match = /^\s*[\[\(]?((?:\d{1,2}:)?\d{1,3}:\d{2})[\]\)]?\s*[-–—:|]?\s*(.*)$/.exec(line);
            if (!match) continue;
            const sec = parseTimestamp(match[1]);
            if (sec === null) continue;
            tags.push({ id: makeId(), time: sec, text: (match[2] || '').trim(), createdAt: now });
            added++;
        }
        if (added > 0) {
            saveTagsForMedia(currentMedia, tags, true);
            renderBody();
            updateTabCounts();
            showToast(`Importadas ${added}`);
        } else {
            showToast('Sin timestamps válidos');
        }
        bulkTextarea.value = '';
        bulkBoxWrap.classList.remove('tt-open');
    }
    function updateTabCounts() {
        if (!tabMineBtn || !tabCommentsBtn) return;
        tabMineBtn.textContent = `MINE (${getCurrentTags().length})`;
        tabCommentsBtn.textContent = (currentMedia && commentsScannedForKey === currentMedia.key)
            ? `COMMENTS (${commentTagsCache.length})`
            : 'COMMENTS';
    }
    function renderBody(focusInputId = null) {
        if (!bodyListEl) return;
        bodyListEl.textContent = '';
        lastPlayingRowId = null;
        if (activeTab === 'mine') {
            if (!currentMedia) {
                bodyListEl.appendChild(el('div', {
                    className: 'tt-empty',
                    textContent: 'No hay video activo en esta URL.\nAbrí "MOMENTS" o usá "Expandir" para ver toda tu biblioteca.'
                }));
                return;
            }
            if (!currentMedia.isLive && (currentMedia.platform === 'kick' || currentMedia.platform === 'twitch')) {
                for (const liveItem of findUnlinkedLiveForChannel(currentMedia.platform, currentMedia.channelKey, currentMedia.key)) {
                    const firstTs = liveItem.firstTagAt || liveItem.tags?.[0]?.createdAt || liveItem.updatedAt;
                    const labelText = `${formatHourMin(firstTs)} ${formatDaySlashMonth(firstTs, liveItem.day, liveItem.month)} ${liveItem.title || currentMedia.channelName}`;
                    bodyListEl.appendChild(el('button', {
                        className: 'tt-link-banner',
                        title: 'Vincular estas marcas del directo a este VOD',
                        onclick: () => {
                            if (linkLiveEntryToVod(currentMedia.platform, currentMedia.channelKey, liveItem.key, {
                                key: currentMedia.key, url: currentMedia.url, title: currentMedia.title
                            })) {
                                renderBody();
                                updateTabCounts();
                                showToast('Directo vinculado al VOD');
                            }
                        }
                    }, [
                        el('span', { className: 'tt-link-banner-plus', textContent: '[+]' }),
                        el('span', { className: 'tt-link-banner-txt', textContent: labelText })
                    ]));
                }
            }
            const tags = getCurrentTags();
            if (!tags.length) {
                bodyListEl.appendChild(el('div', {
                    className: 'tt-empty',
                    textContent: 'Sin marcas en este video.\nPulsá "+" o la tecla "a" para guardar un momento.\nAlt+I para saltar a un minuto exacto.'
                }));
                return;
            }
            const momentMeta = getCurrentMomentMeta();
            let inputToFocus = null;
            for (const tag of tags) {
                const input = el('input', {
                    className: 'tt-desc-input',
                    type: 'text',
                    value: tag.text,
                    placeholder: 'Descripción...',
                    onfocus: () => { selectedTagId = tag.id; },
                    oninput: () => {
                        const found = getCurrentTags().find(x => x.id === tag.id);
                        if (found) { found.text = input.value; flushStore(false); }
                    },
                    onkeydown: (e) => {
                        if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); input.blur(); }
                    }
                });
                if (focusInputId && focusInputId === tag.id) inputToFocus = input;
                const timeBtn = el('button', {
                    className: 'tt-time-btn',
                    textContent: formatTime(tag.time),
                    title: currentMedia.isLive ? 'Clic izq: abrir VOD · Clic central: 2.º plano' : 'Clic izq: saltar · Clic central: 2.º plano'
                });
                timeBtn.addEventListener('click', (e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    selectedTagId = tag.id;
                    renderBody();
                    openMoment(getCurrentMomentMeta() || momentMeta, tag.time, {
                        background: false,
                        allowCurrentTabSeek: !currentMedia?.isLive,
                        feedbackFn: showToast
                    });
                });
                timeBtn.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
                timeBtn.addEventListener('auxclick', (e) => {
                    if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        openMoment(getCurrentMomentMeta() || momentMeta, tag.time, {
                            background: true,
                            allowCurrentTabSeek: false,
                            feedbackFn: showToast
                        });
                    }
                });
                bodyListEl.appendChild(el('div', {
                    className: 'tt-row' + (selectedTagId === tag.id ? ' tt-row-selected' : ''),
                    'data-tt-id': tag.id,
                    'data-tt-time': tag.time
                }, [
                    timeBtn,
                    input,
                    el('div', { className: 'tt-row-controls' }, [
                        el('button', { className: 'tt-mini-btn', textContent: '-1s', title: 'Alt+` (-1s) · Shift (-5s)', onclick: (e) => nudgeTag(tag.id, e.shiftKey ? -5 : -1) }),
                        el('button', { className: 'tt-mini-btn', textContent: '+1s', title: 'Alt++ (+1s) · Shift (+5s)', onclick: (e) => nudgeTag(tag.id, e.shiftKey ? 5 : 1) }),
                        el('button', { className: 'tt-mini-btn tt-del', textContent: '×', title: 'Eliminar', onclick: () => deleteTag(tag.id) })
                    ])
                ]));
            }
            if (inputToFocus) requestAnimationFrame(() => inputToFocus.focus());
            highlightPlayingTag(true);
            return;
        }
        if (activeTab === 'comments') {
            if (!commentTagsCache.length) {
                bodyListEl.appendChild(el('div', { className: 'tt-empty', textContent: 'Sin timestamps en los comentarios cargados.\nAbrí los comentarios y tocá ↻.' }));
                return;
            }
            const momentMeta = getCurrentMomentMeta();
            for (const item of commentTagsCache) {
                const timeBtn = el('button', {
                    className: 'tt-time-btn',
                    textContent: formatTime(item.time),
                    title: currentMedia?.isLive ? 'Clic izq: abrir nueva pestaña · Clic central: 2.º plano' : 'Clic izq: saltar · Clic central: 2.º plano'
                });
                timeBtn.addEventListener('click', (e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openMoment(getCurrentMomentMeta() || momentMeta, item.time, {
                        background: false,
                        allowCurrentTabSeek: !currentMedia?.isLive,
                        feedbackFn: showToast
                    });
                });
                timeBtn.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
                timeBtn.addEventListener('auxclick', (e) => {
                    if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        openMoment(getCurrentMomentMeta() || momentMeta, item.time, {
                            background: true,
                            allowCurrentTabSeek: false,
                            feedbackFn: showToast
                        });
                    }
                });
                bodyListEl.appendChild(el('div', { className: 'tt-row' }, [
                    timeBtn,
                    el('div', { className: 'tt-comment-text', title: `${item.author ? item.author + ': ' : ''}${item.text}` }, [
                        item.author ? el('span', { className: 'tt-comment-author', textContent: item.author }) : null,
                        document.createTextNode(item.text)
                    ]),
                    el('div', { className: 'tt-row-controls' }, [
                        el('button', {
                            className: 'tt-mini-btn',
                            textContent: '+ MINE',
                            onclick: () => {
                                saveTagsForMedia(currentMedia, [...getCurrentTags(), { id: makeId(), time: item.time, text: item.text, createdAt: Date.now() }], true);
                                updateTabCounts();
                                showToast('Guardado en MINE');
                            }
                        })
                    ])
                ]));
            }
            return;
        }
        renderMomentsTab();
    }
    function renderMomentsTab() {
        const store = getStore();
        const curPlatform = currentMedia?.platform || SITE_PLATFORM;
        const pMeta = PLATFORM_META[curPlatform] || { label: curPlatform || 'Plataforma', color: '#3ea6ff' };
        const channelsObj = store.platforms?.[curPlatform]?.channels || {};
        const now = new Date();
        const curY = now.getFullYear();
        const curM = now.getMonth() + 1;
        const prevM = curM === 1 ? 12 : curM - 1;
        const prevY = curM === 1 ? curY - 1 : curY;
        const curKey = `${curY}-${curM}`;
        const prevKey = `${prevY}-${prevM}`;
        const isAllowedRecentMonth = (y, m) => (y === curY && m === curM) || (y === prevY && m === prevM);

        const entries = Object.entries(channelsObj).map(([cKey, cObj]) => {
            let recentCount = 0;
            let totalCount = 0;
            let latest = 0;
            for (const v of Object.values(cObj.videos || {})) {
                const tags = v.tags || [];
                if (!tags.length) continue;
                totalCount += tags.length;
                if (isAllowedRecentMonth(v.year || curY, v.month || curM)) recentCount += tags.length;
                let vidLatest = v.updatedAt || 0;
                for (const t of tags) { if ((t.createdAt || 0) > vidLatest) vidLatest = t.createdAt; }
                if (vidLatest > latest) latest = vidLatest;
            }
            return { cKey, name: cObj.name || cKey, recentCount, totalCount, latest };
        }).filter(x => x.totalCount > 0).sort((a, b) => b.latest - a.latest);

        if (!entries.length) {
            bodyListEl.appendChild(el('div', {
                className: 'tt-empty',
                textContent: `No hay momentos guardados en ${pMeta.label}.\nUsá el botón "Expandir" arriba si querés ver otras plataformas.`
            }));
            return;
        }
        if (momentsExpandedChannel === undefined) {
            momentsExpandedChannel = findLatestMomentInfo(store, curPlatform).channel || entries[0].cKey;
            momentsExpandedMonths.clear();
            momentsExpandedMonths.add(curKey);
        }
        for (const ch of entries) {
            const isExpanded = momentsExpandedChannel === ch.cKey;
            const chWrap = el('div', { className: 'tt-m-ch-wrap' }, [
                el('button', {
                    className: 'tt-m-card' + (isExpanded ? ' tt-m-card-open' : ''),
                    onclick: () => {
                        if (momentsExpandedChannel === ch.cKey) momentsExpandedChannel = null;
                        else {
                            momentsExpandedChannel = ch.cKey;
                            momentsExpandedMonths.clear();
                            momentsExpandedMonths.add(curKey);
                        }
                        bodyListEl.textContent = '';
                        renderMomentsTab();
                    }
                }, [
                    el('div', { className: 'tt-m-left' }, [el('span', { className: 'tt-m-dot', style: `background:${pMeta.color};` }), el('span', { className: 'tt-m-name', textContent: ch.name })]),
                    el('div', { className: 'tt-m-right' }, [
                        el('span', { className: 'tt-m-count', textContent: ch.recentCount === ch.totalCount ? `${ch.totalCount}` : `${ch.recentCount} (${ch.totalCount})` }),
                        el('span', { style: 'font-size:11px;color:#888;', textContent: isExpanded ? '▾' : '▸' })
                    ])
                ])
            ]);
            if (isExpanded) {
                const chBody = el('div', { className: 'tt-m-ch-body' });
                const monthBuckets = new Map([
                    [curKey, { year: curY, month: curM, label: `${MONTHS_ES[curM - 1]} ${curY} (Actual)`, isCurrent: true, videos: [] }],
                    [prevKey, { year: prevY, month: prevM, label: `${MONTHS_ES[prevM - 1]} ${prevY} (Anterior)`, isCurrent: false, videos: [] }]
                ]);
                let hasOlderHidden = false;
                for (const [vKey, vObj] of Object.entries(channelsObj[ch.cKey].videos || {})) {
                    if (!vObj.tags || !vObj.tags.length) continue;
                    const ymKey = `${vObj.year || curY}-${vObj.month || curM}`;
                    if (monthBuckets.has(ymKey)) monthBuckets.get(ymKey).videos.push({ key: vKey, platform: curPlatform, channelKey: ch.cKey, channelName: ch.name, ...vObj });
                    else hasOlderHidden = true;
                }
                for (const [ymKey, bucket] of monthBuckets.entries()) {
                    const videos = bucket.videos.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                    const mOpen = momentsExpandedMonths.has(ymKey);
                    chBody.appendChild(el('button', {
                        className: 'tt-m-month-hdr' + (bucket.isCurrent ? ' tt-m-current' : ''),
                        onclick: () => {
                            if (mOpen) momentsExpandedMonths.delete(ymKey);
                            else momentsExpandedMonths.add(ymKey);
                            bodyListEl.textContent = '';
                            renderMomentsTab();
                        }
                    }, [
                        el('span', { textContent: `${mOpen ? '▾' : '▸'} ${bucket.label}` }),
                        el('span', { className: 'tt-m-count', textContent: `${videos.reduce((acc, v) => acc + v.tags.length, 0)}` })
                    ]));
                    if (!mOpen) continue;
                    if (!videos.length) {
                        chBody.appendChild(el('div', { className: 'tt-hint', style: 'padding:3px 10px 6px;', textContent: 'Sin momentos registrados en este mes.' }));
                        continue;
                    }
                    for (const v of videos) {
                        const hdrChildren = [
                            el('span', { className: 'tt-m-video-title', title: v.title, textContent: v.title }),
                            el('span', { className: 'tt-m-badge', textContent: `${formatShortDate(v.day, v.month)}${v.isLive && !v.vodKey ? ' · LIVE' : ''}` })
                        ];
                        if (v.isLive && !v.vodKey && v.vodArchiveUrl) {
                            hdrChildren.push(el('button', { className: 'tt-m-vodlink', title: 'Abrir archivo de VODs', textContent: 'VODs', onclick: () => GM_openInTab(v.vodArchiveUrl, { active: true, insert: true }) }));
                        }
                        const videoBox = el('div', { className: 'tt-m-video' }, [el('div', { className: 'tt-m-video-hdr' }, hdrChildren)]);
                        for (const t of v.tags) {
                            const row = el('div', { className: 'tt-m-tag-row', title: 'Clic izq: abrir VOD · Clic central: abrir en 2.º plano' }, [
                                el('span', { className: 'tt-time-btn', textContent: formatTime(t.time) }),
                                el('span', { className: 'tt-m-tag-txt', textContent: t.text || '(Sin nota)' })
                            ]);
                            attachMomentClicks(row, () => v, () => t.time, showToast);
                            videoBox.appendChild(row);
                        }
                        chBody.appendChild(videoBox);
                    }
                }
                if (hasOlderHidden) {
                    chBody.appendChild(el('div', { className: 'tt-hint', style: 'padding:5px 8px;text-align:center;', textContent: 'Hay meses anteriores disponibles en "Expandir".' }));
                }
                chWrap.appendChild(chBody);
            }
            bodyListEl.appendChild(chWrap);
        }
    }
    function highlightPlayingTag(force = false) {
        if (!isPanelOpen || !bodyListEl || activeTab !== 'mine' || getConfig().collapsed || !currentMedia) return;
        const now = getEffectiveNowSeconds();
        const rows = bodyListEl.children;
        let activeRow = null;
        let activeId = null;
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const tAttr = row.getAttribute('data-tt-time');
            if (tAttr === null) continue;
            if (Number(tAttr) <= now) {
                activeRow = row;
                activeId = row.getAttribute('data-tt-id');
            } else break;
        }
        if (!force && activeId === lastPlayingRowId) return;
        lastPlayingRowId = activeId;
        for (let i = 0; i < rows.length; i++) rows[i].classList.toggle('tt-row-playing', rows[i] === activeRow);
    }
    function onVideoTimeUpdate() {
        const now = performance.now();
        if (now - lastTimeCheck < 800) return;
        lastTimeCheck = now;
        if (currentMedia?.isLive && (currentMedia.platform === 'kick' || currentMedia.platform === 'twitch')) {
            const vid = getActiveVideo(currentMedia.platform);
            const clockSec = readLiveClockSeconds(currentMedia.platform, vid);
            if (clockSec !== null && vid) syncLiveOffset(currentMedia, vid, clockSec);
        }
        highlightPlayingTag(false);
    }
    function syncVideoListener(enable) {
        const video = currentMedia ? getActiveVideo(currentMedia.platform) : null;
        if (attachedVideo && (attachedVideo !== video || !enable)) {
            attachedVideo.removeEventListener('timeupdate', onVideoTimeUpdate);
            attachedVideo = null;
        }
        if (enable && video && attachedVideo !== video) {
            attachedVideo = video;
            video.addEventListener('timeupdate', onVideoTimeUpdate, { passive: true });
        }
    }

    let lastCheckedHref = location.href;
    function onRouteMaybeChanged() {
        if (location.href === lastCheckedHref) return;
        lastCheckedHref = location.href;
        hadIncomingSeekHash = false;
        lastResumedAttemptKey = null;
        closeJumpModal();
        const hasSeekHash = processIncomingSeekHash();
        const nextMedia = detectMediaContext();
        if (nextMedia?.isLive) {
            ensureLiveMeta(nextMedia, 0);
        } else if (nextMedia) {
            if (nextMedia.vodId && (storeCache || GM_getValue(STORE_KEY, null))) tryAutoLinkCurrentVod(nextMedia);
            if (!hasSeekHash && getConfig().autoResume) tryAutoResume(nextMedia);
        }
        if (!isPanelOpen) {
            currentMedia = null;
            return;
        }
        const prevPlat = currentMedia?.platform;
        currentMedia = nextMedia;
        selectedTagId = null;
        commentTagsCache = [];
        commentsScannedForKey = null;
        if (currentMedia?.platform && currentMedia.platform !== prevPlat) momentsExpandedChannel = undefined;
        videoIdBadgeEl.textContent = currentMedia ? `(${currentMedia.shortId})` : '(MOMENTS)';
        placePanel();
        renderBody();
        updateTabCounts();
        syncVideoListener(Boolean(currentMedia));
    }

    function isTypingTarget(target) {
        if (!target) return false;
        const tag = target.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    }
    function isAltGraph(e) {
        return typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
    }

    function registerKeyListeners() {
        window.addEventListener('blur', () => { rightAltHeld = false; });
        window.addEventListener('keyup', (e) => {
            if (e.code === 'AltRight' || e.key === 'AltGraph') { rightAltHeld = false; return; }
            if (isJumpModalOpen() && (e.key === 'Escape' || e.keyCode === 27)) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                closeJumpModal();
            }
        }, true);
        document.addEventListener('keydown', (e) => {
            if (isJumpModalOpen() && (e.key === 'Escape' || e.keyCode === 27)) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                closeJumpModal();
            }
        }, true);
        window.addEventListener('keydown', (e) => {
            if (e.code === 'AltRight' || e.key === 'AltGraph') { rightAltHeld = true; return; }
            if (isJumpModalOpen() && (e.key === 'Escape' || e.keyCode === 27)) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                closeJumpModal();
                return;
            }
            const altGraphActive = isAltGraph(e) || rightAltHeld;
            const hasAlt = e.altKey || altGraphActive;
            const onlyAlt = hasAlt && !e.metaKey && (!e.ctrlKey || altGraphActive);

            if (onlyAlt) {
                const lower = (e.key || '').toLowerCase();
                if (e.code === 'KeyI' || lower === 'i') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (isJumpModalOpen()) closeJumpModal();
                    else openJumpModal();
                    return;
                }
                if (IS_TIMETAGS_SITE) {
                    if (e.code === 'KeyT' || lower === 't') {
                        e.preventDefault();
                        e.stopPropagation();
                        setPanelOpen(!isPanelOpen);
                        return;
                    }
                    if (e.code === 'KeyU' || lower === 'u') {
                        e.preventDefault();
                        e.stopPropagation();
                        toggleYouTubeFloating();
                        return;
                    }
                    if (getConfig().shortcuts) {
                        const isBack = e.code === 'BracketLeft' || e.key === '`' || e.key === '[' || e.key === '^';
                        const isFwd = e.code === 'BracketRight' || e.code === 'NumpadAdd' || e.key === '+' || e.key === ']' || e.key === '*';
                        if (isBack || isFwd) {
                            e.preventDefault();
                            e.stopPropagation();
                            const step = e.shiftKey ? 5 : 1;
                            nudgeTag(selectedTagId, isFwd ? step : -step);
                            return;
                        }
                    }
                }
            }
            if (IS_TIMETAGS_SITE && getConfig().shortcuts && !e.ctrlKey && !e.metaKey && !hasAlt && !isTypingTarget(e.target)) {
                if ((e.key || '').toLowerCase() === 'a') {
                    e.preventDefault();
                    e.stopPropagation();
                    addCurrentTimestamp(true);
                }
            }
        }, true);
    }

    function mainBoot() {
        if (IS_HUB_PAGE) {
            GM_addValueChangeListener(ACK_KEY, (_name, _old, ack, remote) => {
                if (!remote || !ack || ack.reqId !== pendingAckReqId) return;
                if (pendingAckResolve) { const r = pendingAckResolve; pendingAckResolve = null; pendingAckReqId = null; r(ack); }
            });
            initHubPage();
            return;
        }

        registerKeyListeners();
        if (!IS_TIMETAGS_SITE) return;

        GM_addValueChangeListener(ACK_KEY, (_name, _old, ack, remote) => {
            if (!remote || !ack || ack.reqId !== pendingAckReqId) return;
            if (pendingAckResolve) { const r = pendingAckResolve; pendingAckResolve = null; pendingAckReqId = null; r(ack); }
        });
        GM_addValueChangeListener(HUB_ACK_KEY, (_name, _old, ack, remote) => {
            if (!remote || !ack || ack.reqId !== pendingHubAckReqId) return;
            if (pendingHubAckResolve) { const r = pendingHubAckResolve; pendingHubAckResolve = null; pendingHubAckReqId = null; r(ack); }
        });
        GM_addValueChangeListener(CMD_KEY, (_name, _old, cmd, remote) => {
            if (!remote || !cmd || !cmd.reqId || cmd.v !== PROTOCOL_V || cmd.senderTabId === TAB_INSTANCE_ID) return;
            const media = detectMediaContext();
            if (!media || media.isLive) return;
            const matchesKey = media.key === cmd.targetKey || (cmd.vodKey && media.key === cmd.vodKey);
            const matchesUrl = cmd.targetUrl && media.url === cmd.targetUrl;
            if (!matchesKey && !matchesUrl) return;
            currentMedia = media;
            try { window.focus(); } catch { }
            const res = seekToVod(cmd.seconds);
            GM_setValue(ACK_KEY, { reqId: cmd.reqId, ok: res.ok, reason: res.reason || '', ts: Date.now() });
            showMiniToast(res.ok ? `⏱ Saltado a ${formatTime(cmd.seconds)}` : `⚠ ${res.reason}`);
        });
        GM_addValueChangeListener(STORE_KEY, (_name, _old, newVal, remote) => {
            if (!remote || !storeCache) return;
            if (storeDirty) { flushStore(true); return; }
            storeCache = normalizeStore(newVal);
            if (isPanelOpen) { renderBody(); updateTabCounts(); }
        });

        const onLeaveOrHide = () => {
            if (storeDirty) flushStore(true);
            saveCurrentResumeProgress();
        };
        window.addEventListener('pagehide', onLeaveOrHide);
        window.addEventListener('beforeunload', onLeaveOrHide);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) onLeaveOrHide();
        });
        window.addEventListener('yt-navigate-start', () => saveCurrentResumeProgress());
        window.addEventListener('yt-navigate-finish', () => setTimeout(onRouteMaybeChanged, 120));
        window.addEventListener('popstate', () => setTimeout(onRouteMaybeChanged, 150));
        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigate', () => saveCurrentResumeProgress());
            window.navigation.addEventListener('navigatesuccess', () => setTimeout(onRouteMaybeChanged, 200));
        } else {
            const titleEl = document.querySelector('head > title');
            if (titleEl) {
                new MutationObserver(() => setTimeout(onRouteMaybeChanged, 200))
                    .observe(titleEl, { childList: true, characterData: true, subtree: true });
            }
        }

        const hasSeekHash = processIncomingSeekHash();
        const initialMedia = detectMediaContext();
        if (initialMedia?.isLive) {
            ensureLiveMeta(initialMedia, 0);
        } else if (initialMedia) {
            if (initialMedia.vodId && GM_getValue(STORE_KEY, null)) tryAutoLinkCurrentVod(initialMedia);
            if (!hasSeekHash && getConfig().autoResume) tryAutoResume(initialMedia);
        }
    }

    function scheduleMainBoot() {
        const run = () => {
            if (typeof requestIdleCallback === 'function') requestIdleCallback(mainBoot, { timeout: 1500 });
            else setTimeout(mainBoot, 200);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
        else run();
    }
    scheduleMainBoot();
})();

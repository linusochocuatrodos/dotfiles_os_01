// ==UserScript==
// @name                 YouTube Ads-Bypass (Stealth)
// @name:es              YouTube Ads-Bypass (Saltar y ocultar todos los anuncios)
// @namespace            YouTube_Ad-Bypass_Fckoff
// @version              2.2.2
// @description          Salta anuncios al instante sin pausas y oculta banners/overlays sin alterar window.fetch para evitar detección.
// @author               WakeUpNeo (Improved)
// @match                *://www.youtube.com/*
// @match                *://music.youtube.com/*
// @run-at               document-start
// @inject-into          page
// @grant                none
// @license              MIT
// ==/UserScript==

(function () {
    'use strict';

    // Evita ejecutar dos veces el script en la misma página
    if (window.__ytAdBypassLoaded) return;
    window.__ytAdBypassLoaded = true;

    const VERSION = '2.2.2';

    const CONFIG = {
        debug: false,           // true = resumen en consola por cada video (ver "diagnóstico" más abajo)
        hideElements: true,     // false = no inyecta CSS (solo lógica JS). Sirve para descartar que el ocultamiento influya
        requestNoAd: false,     // true = pide a YouTube "sin anuncios" en la solicitud del reproductor (ver nota más abajo)
        clickSkipButton: false, // YouTube ignora los clics generados por script (isTrusted); desactivado para no generar eventos inútiles
        stuckMs: 3000,          // un anuncio que sigue activo pasado este tiempo se considera "atascado" (informe con debug:true)
        reloadIfStuckMs: 0,     // >0 (ej. 4000): si un anuncio inicial no se logra saltar en ese tiempo, recarga la página
                                //   (máx. 2 veces por video). Automatiza el "F5 hasta que no salga anuncio".
        prefix: '[YouTube Ads-Bypass]',
        skipClickThrottleMs: 250,
        adPollMs: 250,          // Revisión extra mientras dura un anuncio (por si "timeupdate" no dispara)
        adPlaybackRate: 16,     // Velocidad durante el anuncio
        maxAdSeekSeconds: 600   // Si la duración supera esto, no se salta al final (protege el video real)
    };

    const LANGS = {
        ar: { wait_or_skip: 'انتظر أو اضغط تخطي' },
        bn: { wait_or_skip: 'অপেক্ষা করুন বা স্কিপ টিপুন' },
        cs: { wait_or_skip: 'Počkejte nebo klikněte na Přeskočit' },
        de: { wait_or_skip: 'Warten oder Überspringen' },
        el: { wait_or_skip: 'Περιμένετε ή πατήστε Παράλειψη' },
        en: { wait_or_skip: 'Wait or Press Skip' },
        es: { wait_or_skip: 'Saltando anuncio...' },
        fa: { wait_or_skip: 'منتظر بمانید یا رد کردن را فشار دهید' },
        fr: { wait_or_skip: 'Attendre ou Passer' },
        he: { wait_or_skip: 'המתן או לחץ על דילוג' },
        hi: { wait_or_skip: 'प्रतीक्षा करें या छोड़ें दबाएं' },
        hu: { wait_or_skip: 'Várjon vagy nyomja meg a Kihagyást' },
        id: { wait_or_skip: 'Tunggu atau Tekan Lewati' },
        it: { wait_or_skip: 'Aspetta o Premi Salta' },
        ja: { wait_or_skip: '待つかスキップを押す' },
        ko: { wait_or_skip: '기다리거나 건너뛰기 누르기' },
        nl: { wait_or_skip: 'Wacht of druk op Overslaan' },
        pl: { wait_or_skip: 'Czekaj lub naciśnij Pomiń' },
        pt: { wait_or_skip: 'Aguarde ou Pressione Pular' },
        ro: { wait_or_skip: 'Așteaptă sau apasă Sari' },
        ru: { wait_or_skip: 'Подождите или нажмите Пропустить' },
        sv: { wait_or_skip: 'Vänta eller tryck på Hoppa över' },
        th: { wait_or_skip: 'รอหรือกดข้าม' },
        tr: { wait_or_skip: 'Bekleyin veya Atla Tuşuna Basın' },
        uk: { wait_or_skip: 'Зачекайте або натисніть Пропустити' },
        vi: { wait_or_skip: 'Chờ hoặc nhấn Bỏ qua' },
        zh: { wait_or_skip: '等待或点击跳过' }
    };

    const userLang = (navigator.language || 'en').substring(0, 2).toLowerCase();
    const LNG = LANGS[userLang] || LANGS.en;

    function log(message) {
        if (!CONFIG.debug) return;
        console.log(`${CONFIG.prefix} ⚙️ ${message}`);
    }

    // =========================================================================
    // OPCIONAL (requestNoAd): evitar que YouTube sirva el anuncio
    //
    // La espera de unos segundos antes de que arranque el video ("fake buffering") es una
    // pausa que impone el servidor sobre el video real, de duración ≈ 80% del anuncio que
    // te iba a servir. Saltar o esconder el anuncio no la quita: ya está decidida. La única
    // forma de evitarla desde un script es que el anuncio no se sirva. Para eso se añade
    // "isInlinePlaybackNoAd":true a la solicitud del reproductor (misma técnica que usan
    // las listas de filtros de uBlock Origin). No toca fetch ni XHR: solo JSON.stringify y
    // Object.assign, y siempre devuelve el resultado original si algo falla.
    //
    // Límites: solo aplica al navegar dentro de YouTube (clic en otro video). En una carga
    // completa de la página (F5 o enlace directo) la primera respuesta ya viene incrustada
    // en el HTML y no se puede modificar. Y según los mantenedores de uBlock Origin parte
    // del problema depende de la cuenta, así que no hay garantía.
    // =========================================================================
    const CTX_RE = /"contentPlaybackContext":\{(\})?/;
    const addNoAdFlag = (text) => {
        if (typeof text !== 'string') return text;
        if (text.indexOf('"contentPlaybackContext":{') === -1) return text;
        if (text.indexOf('"isInlinePlaybackNoAd"') !== -1) return text;
        return text.replace(CTX_RE, (m, close) =>
            '"contentPlaybackContext":{"isInlinePlaybackNoAd":true' + (close ? '}' : ','));
    };

    const installRequestHook = () => {
        try {
            JSON.stringify = new Proxy(JSON.stringify, {
                apply(target, thisArg, args) {
                    const out = Reflect.apply(target, thisArg, args);
                    try {
                        const patched = addNoAdFlag(out);
                        if (patched !== out) log('Solicitud del reproductor: añadido isInlinePlaybackNoAd');
                        return patched;
                    } catch (_) { return out; }
                }
            });
        } catch (_) {} // JSON.stringify puede estar bloqueado por YouTube; Object.assign cubre ese caso

        try {
            Object.assign = new Proxy(Object.assign, {
                apply(target, thisArg, args) {
                    const out = Reflect.apply(target, thisArg, args);
                    try {
                        if (args.length === 3 && out && typeof out.body === 'string') {
                            const patched = addNoAdFlag(out.body);
                            if (patched !== out.body) {
                                out.body = patched;
                                log('Solicitud del reproductor: añadido isInlinePlaybackNoAd');
                            }
                        }
                    } catch (_) {}
                    return out;
                }
            });
        } catch (_) {}
    };

    if (CONFIG.requestNoAd && location.hostname === 'www.youtube.com') installRequestHook();

    // =========================================================================
    // Selectores
    // =========================================================================
    const SELECTORS = {
        // Dentro del reproductor: se ocultan SIN display:none, así el botón "Saltar"
        // sigue renderizado y se puede clickear por código.
        hideInPlayer: [
            '.ytp-ad-message-container',
            '.ytp-ad-player-overlay-layout__player-card-container',
            '.ytp-ad-player-overlay-layout__ad-info-container',
            '.ytp-ad-player-overlay-layout__ad-disclosure-banner-container',
            '.ytp-ad-player-overlay',
            '.ytp-ad-image-overlay',
            '.ytp-ad-avatar',
            '.ytp-ad-button-vm',
            '.ad-showing .ytp-cued-thumbnail-overlay',
            '.ad-interrupting .ytp-cued-thumbnail-overlay',
            '.ad-showing .ytp-spinner',
            '.ad-interrupting .ytp-spinner'
        ],
        // Fuera del reproductor: display:none, para no dejar huecos en el layout
        hideRemove: [
            'ytd-player-legacy-desktop-watch-ads-renderer',
            'ytd-ad-slot-renderer',
            '#masthead-ad',
            '.yt-mealbar-promo-renderer',
            'ytd-banner-promo-renderer',
            'ytd-statement-banner-renderer',
            'ytd-primetime-promo-renderer',
            'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"]',
            'ytmusic-mealbar-promo-renderer',
            'ytd-in-feed-ad-layout-renderer',
            'ytd-companion-slot-renderer',
            '#player-ads',
            '.ytd-video-masthead-ad-v3-renderer',
            'ytd-ad-selection-preview-renderer',
            'ytd-promoted-sparkles-web-renderer',
            'ytd-promoted-video-renderer',
            'ytd-compact-promoted-video-renderer',
            'ytd-display-ad-renderer',
            'ytd-search-pyv-renderer',
            'ytd-action-companion-ad-renderer',
            'ytd-brand-video-singleton-renderer',
            'ytd-brand-video-shelf-renderer'
        ],
        // Requieren :has(). Van en una regla aparte: si el navegador no soporta :has(),
        // un solo selector inválido anularía toda la lista.
        hideRemoveHas: [
            'tp-yt-paper-dialog:has(ytd-enforcement-message-view-model)',
            'ytd-rich-item-renderer:has(ytd-ad-slot-renderer)',
            'ytd-rich-section-renderer:has(ytd-ad-slot-renderer)'
        ],
        player: ['#movie_player', '.html5-video-player'],
        // Orden de prioridad: primero el <button> real; los contenedores solo como último recurso.
        // (Un clic en el contenedor no activa el botón de dentro.)
        skipButtons: [
            'button.ytp-skip-ad-button',
            'button.ytp-ad-skip-button-modern',
            'button.ytp-ad-skip-button',
            '.ytp-skip-ad-button',
            '.ytp-ad-skip-button-modern',
            '.ytp-ad-skip-button',
            '.ytp-ad-skip-button-container'
        ],
        // En orden de prioridad (querySelector con lista devuelve el primero en el DOM, no el primero de la lista)
        dismissButtons: ['#dismiss-button button', '#dismiss-button']
    };

    const selectors = {
        hideInPlayer: SELECTORS.hideInPlayer.join(', '),
        hideRemove: SELECTORS.hideRemove.join(', '),
        hideRemoveHas: SELECTORS.hideRemoveHas.join(', '),
        player: SELECTORS.player.join(', ')
    };

    // =========================================================================
    // CSS
    // =========================================================================
    let styleEl = null;
    const injectStyles = () => {
        if (!CONFIG.hideElements) return;
        if (styleEl && styleEl.isConnected) return;
        const target = document.head || document.documentElement;
        if (!target) return;

        styleEl = document.createElement('style');
        styleEl.id = 'yt-ads-bypass-style';
        styleEl.textContent = `
            @keyframes animateSkip {
                0% { transform: translate(-8px, 0); opacity: 0; }
                25% { opacity: 1; }
                75% { opacity: 1; }
                100% { transform: translate(30px, 0); opacity: 0; }
            }
            ${selectors.hideInPlayer} {
                display: flex !important;
                visibility: hidden !important;
                opacity: 0 !important;
                pointer-events: none !important;
                height: 1px !important;
                width: 1px !important;
                overflow: hidden !important;
            }
            ${selectors.hideRemove} {
                display: none !important;
            }
            @supports selector(:has(*)) {
                ${selectors.hideRemoveHas} {
                    display: none !important;
                }
                /* Oculta el toast "¿El video se interrumpe?" */
                ytd-popup-container yt-notification-action-renderer:has(a[href*="support.google.com/youtube/answer/3037019"]),
                ytd-popup-container tp-yt-paper-toast:has(a[href*="support.google.com/youtube/answer/3037019"]),
                ytd-popup-container yt-notification-action-renderer:has(#check_ad_blockers),
                ytd-popup-container tp-yt-paper-toast:has(#check_ad_blockers),
                ytd-popup-container tp-yt-paper-toast:has(a[href*="check_ad_blockers"]),
                /* Evita que el fondo gris del modal anti-adblock bloquee el mouse */
                body:has(ytd-enforcement-message-view-model) > tp-yt-iron-overlay-backdrop {
                    display: none !important;
                    visibility: hidden !important;
                    pointer-events: none !important;
                    opacity: 0 !important;
                }
            }
            /* Oculta visualmente el video solo durante el anuncio sin cambiar su tamaño */
            .ad-showing video,
            .ad-interrupting video {
                opacity: 0 !important;
            }
            .ad-showing .ytp-skip-ad-button,
            .ad-showing .ytp-ad-skip-button-modern,
            .ad-showing .ytp-ad-skip-button {
                text-transform: uppercase !important;
                border: 1px solid #fd0 !important;
                background-color: rgba(255, 230, 50, 0.65) !important;
                box-shadow: 0 0 20px #fc0 !important;
            }
            .ad-simple-attributed-string {
                visibility: hidden;
            }
            .ad-simple-attributed-string::before {
                content: ${JSON.stringify(LNG.wait_or_skip)};
                display: flex !important;
                visibility: visible;
                color: white;
                width: 100% !important;
                justify-content: center !important;
                white-space: nowrap !important;
            }
            .ytp-skip-ad-button__icon {
                transform: translate(-8px, 0);
                animation: 1s linear 0s infinite animateSkip;
            }
        `;
        target.appendChild(styleEl);
        log('Styles injected');
    };

    // =========================================================================
    // Estado
    // =========================================================================
    let player = null;
    let playerObserver = null;
    let popupObserver = null;
    let boundVideo = null;
    let lastSkipClick = 0;
    let adPollTimer = null;
    let modalTimer = null;

    const adState = {
        active: false, wasPlaying: false, playAttempted: false,
        startedAt: 0, reports: 0,
        seeks: 0, seekReverts: 0, lastSeekTarget: 0,
        rateSets: 0, rateResets: 0, clicks: 0
    };
    let mismatchReported = false;   // interfaz de anuncio visible pero sin ad-showing (solo debug)
    let hadContentPlayback = false; // ¿ya arrancó el video real en esta navegación?
    let reloadRequested = false;    // la recarga se pide una sola vez por carga de página

    // Último estado del video REAL (fuera de anuncios). Se actualiza por eventos, así no
    // depende de leer el video justo cuando YouTube ya pudo haberlo modificado.
    // "known" = ya se observó el video real. Si el primer anuncio llega antes (pre-roll),
    // se toma una foto del estado al detectar el anuncio.
    const contentState = { known: false, muted: false, rate: 1 };

    // -------------------------------------------------------------------------
    // Diagnóstico (solo con debug:true). Mide cuánto tarda en arrancar el video real
    // tras saltar un anuncio y lo compara con la duración del anuncio. Si la espera es
    // ≈ 80% del anuncio, es la pausa impuesta por el servidor y no algo de este script.
    // -------------------------------------------------------------------------
    const diag = { navAt: performance.now(), adEndAt: 0, ads: new Map(), pending: true };

    const diagReset = () => {
        diag.navAt = performance.now();
        diag.adEndAt = 0;
        diag.ads.clear();
        diag.pending = true;
    };

    const diagNoteAd = (video) => {
        if (!CONFIG.debug) return;
        const d = video.duration;
        if (Number.isFinite(d) && d > 0) diag.ads.set(`${video.currentSrc}|${d}`, d);
    };

    const diagReport = () => {
        if (!CONFIG.debug || !diag.pending || adState.active || isAdActive()) return;
        diag.pending = false;
        const now = performance.now();
        if (diag.ads.size) {
            const adSec = [...diag.ads.values()].reduce((a, b) => a + b, 0);
            const waitSec = (now - (diag.adEndAt || diag.navAt)) / 1000;
            const ratio = waitSec / adSec;
            const match = ratio >= 0.6 && ratio <= 1.3;
            log(`Anuncio(s): ${adSec.toFixed(1)}s | espera hasta que arranca el video: ${waitSec.toFixed(1)}s | ratio ${ratio.toFixed(2)}` +
                (match ? ' → coincide con la pausa del servidor (~80% del anuncio)' : ''));
        } else {
            log(`Sin anuncio | el video arrancó ${((now - diag.navAt) / 1000).toFixed(1)}s después de navegar`);
        }
    };

    const safePlay = (video) => {
        try {
            const p = video.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) {}
    };

    const isRendered = (el) => el.getClientRects().length > 0;

    // =========================================================================
    // Modal anti-adblock
    // =========================================================================
    const clearEnforcementModal = () => {
        const enforcement = document.querySelector('ytd-enforcement-message-view-model');
        if (!enforcement) return;

        // Solo el botón de cerrar (nunca "Permitir anuncios" u otros botones)
        for (const sel of SELECTORS.dismissButtons) {
            const btn = enforcement.querySelector(sel);
            if (btn) {
                try { btn.click(); } catch (_) {}
                break;
            }
        }

        const dialog = enforcement.closest('tp-yt-paper-dialog');
        if (dialog) {
            try {
                if (typeof dialog.close === 'function') dialog.close();
            } catch (_) {}
            dialog.removeAttribute('opened');
            dialog.remove();
        }

        document.querySelectorAll('tp-yt-iron-overlay-backdrop').forEach((bd) => {
            bd.classList.remove('opened');
            bd.remove();
        });

        if (document.body) document.body.style.overflow = '';
        document.documentElement.style.overflow = '';

        const video = document.querySelector('#movie_player video, .html5-video-player video');
        if (video && video.paused) safePlay(video);
        log('Modal anti-adblock cerrado');
    };

    // Aviso "¿El video se interrumpe?": se detecta por su enlace/id o por su texto (es/en).
    // Se oculta solo mientras su contenido coincide: YouTube reutiliza el mismo elemento para
    // otros avisos legítimos ("Guardado en Ver más tarde"), que deben seguir viéndose.
    const TOAST_SELECTOR = 'tp-yt-paper-toast, yt-notification-action-renderer';
    const TOAST_LINK_SELECTOR = '#check_ad_blockers, a[href*="3037019"], a[href*="check_ad_blockers"]';
    const TOAST_TEXT_RE = /se interrumpe|experiencing interruptions/i;

    const hideInterruptionToasts = () => {
        document.querySelectorAll(TOAST_SELECTOR).forEach((t) => {
            const hit = !!t.querySelector(TOAST_LINK_SELECTOR) || TOAST_TEXT_RE.test(t.textContent || '');
            const hidden = t.hasAttribute('data-ytab-hidden');
            if (hit && !hidden) {
                t.setAttribute('data-ytab-hidden', '');
                t.style.setProperty('display', 'none', 'important');
                try { if (typeof t.close === 'function') t.close(); } catch (_) {}
                log('Aviso "¿El video se interrumpe?" ocultado');
            } else if (!hit && hidden) {
                t.removeAttribute('data-ytab-hidden');
                t.style.removeProperty('display');
            }
        });
    };

    // El observer dispara con CADA cambio del DOM de YouTube; se limita a una revisión por ráfaga.
    const scheduleModalCheck = () => {
        if (modalTimer) return;
        modalTimer = setTimeout(() => {
            modalTimer = null;
            clearEnforcementModal();
            hideInterruptionToasts();
        }, 100);
    };

    const setupPopupObserver = () => {
        if (popupObserver || !document.body) return;
        popupObserver = new MutationObserver(scheduleModalCheck);
        // characterData: el texto del aviso se rellena después de montarlo
        popupObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
        clearEnforcementModal();
    };

    // =========================================================================
    // Salto de anuncios
    // =========================================================================
    const AD_CLASS_SELECTOR = '.ad-showing, .ad-interrupting';
    const isAdActive = () => !!(
        player && (player.closest(AD_CLASS_SELECTOR) || player.querySelector(AD_CLASS_SELECTOR))
    );

    // Con varios <video> en el reproductor, el del anuncio es el que está reproduciendo y dura poco
    const pickAdVideo = (fallback) => {
        const vids = player.querySelectorAll('video');
        if (vids.length < 2) return fallback;
        for (const v of vids) {
            if (!v.paused && Number.isFinite(v.duration) && v.duration > 0 && v.duration <= CONFIG.maxAdSeekSeconds) return v;
        }
        return fallback;
    };

    const findSkipButton = () => {
        for (const sel of SELECTORS.skipButtons) {
            for (const el of player.querySelectorAll(sel)) {
                // Si es un contenedor, usar el <button> de dentro
                const target = el.tagName === 'BUTTON' ? el : (el.querySelector('button') || el);
                if (isRendered(target) && target.getAttribute('aria-hidden') !== 'true' && !target.disabled) {
                    return target;
                }
            }
        }
        return null;
    };

    // Secuencia completa de punteros + clic, por si el botón escucha pointerdown/mouseup
    const pressButton = (el) => {
        try {
            const r = el.getBoundingClientRect();
            const base = {
                bubbles: true, cancelable: true, composed: true, view: window, button: 0,
                clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
            };
            const Ptr = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
            el.dispatchEvent(new Ptr('pointerdown', base));
            el.dispatchEvent(new MouseEvent('mousedown', base));
            el.dispatchEvent(new Ptr('pointerup', base));
            el.dispatchEvent(new MouseEvent('mouseup', base));
        } catch (_) {}
        el.click();
    };

    const tryClickSkipButton = () => {
        if (!CONFIG.clickSkipButton || !player) return false;
        const now = Date.now();
        if (now - lastSkipClick < CONFIG.skipClickThrottleMs) return false;

        const btn = findSkipButton();
        if (!btn) return false;
        lastSkipClick = now;
        adState.clicks++;
        pressButton(btn);
        log('Skip button clicked');
        return true;
    };

    // Informe (debug) y recarga opcional cuando un anuncio no se logra saltar
    const describeVideo = (v) =>
        `${String(v.className || '-').trim()} dur=${v.duration} t=${Number(v.currentTime).toFixed(2)} rate=${v.playbackRate}` +
        ` paused=${v.paused} ready=${v.readyState} muted=${v.muted} src=${String(v.currentSrc).slice(0, 12)}`;

    const playerApi = (name) => {
        try { return typeof player[name] === 'function' ? player[name]() : 'n/a'; } catch (_) { return 'err'; }
    };

    // Se imprime SIEMPRE (console.warn): un anuncio que no se salta es un fallo y los datos son
    // necesarios para corregirlo. Aparece en la consola (F12) del navegador.
    const reportStuckAd = () => {
        const vids = [...player.querySelectorAll('video')].map(describeVideo);
        const btns = [...player.querySelectorAll(SELECTORS.skipButtons.join(','))].map((b) =>
            `${b.tagName.toLowerCase()}.${String(b.className).trim().replace(/\s+/g, '.')} rendered=${isRendered(b)} disabled=${!!b.disabled}`);
        console.warn(`${CONFIG.prefix} ANUNCIO SIN SALTAR (informe ${adState.reports}) | v${VERSION} | ` +
            `${Math.round((Date.now() - adState.startedAt) / 1000)}s | player#${player.id} class="${player.className}" | ` +
            `seeks=${adState.seeks} reverts=${adState.seekReverts} rateSets=${adState.rateSets} rateResets=${adState.rateResets} clicks=${adState.clicks} | ` +
            `api: adState=${playerApi('getAdState')} playerState=${playerApi('getPlayerState')} t=${playerApi('getCurrentTime')} dur=${playerApi('getDuration')} | ` +
            `videos(${document.querySelectorAll('video').length} en la página)=[${vids.join(' ; ')}] | botones=[${btns.join(' ; ') || 'ninguno'}]`);
    };

    // (debug) Interfaz de anuncio visible pero el reproductor no marca ad-showing: fallo de detección
    const AD_UI_SELECTOR = '.ytp-ad-player-overlay-layout, .ytp-ad-skip-button-container, .ytp-skip-ad-button, .ytp-ad-text, .ytp-ad-preview-container';
    const checkAdUiMismatch = () => {
        if (!CONFIG.debug || mismatchReported || !player || adState.active || isAdActive()) return;
        const ui = player.querySelector(AD_UI_SELECTOR);
        if (!ui || !isRendered(ui)) return;
        mismatchReported = true;
        const holder = document.querySelector(AD_CLASS_SELECTOR);
        console.warn(`${CONFIG.prefix} INTERFAZ DE ANUNCIO VISIBLE SIN ad-showing | v${VERSION} | player#${player.id} class="${player.className}" | ` +
            `ui=${ui.tagName.toLowerCase()}.${String(ui.className).trim().replace(/\s+/g, '.')} | ` +
            `elemento con ad-showing=${holder ? `${holder.tagName.toLowerCase()}#${holder.id}.${String(holder.className).trim().replace(/\s+/g, '.')}` : 'ninguno'}`);
    };

    const maybeReloadStuckAd = (elapsed) => {
        if (!CONFIG.reloadIfStuckMs || elapsed < CONFIG.reloadIfStuckMs || reloadRequested) return;
        if (hadContentPlayback || document.hidden || !/^\/watch/.test(location.pathname)) return;
        try {
            const id = new URL(location.href).searchParams.get('v') || '';
            const key = 'ytAdBypassReloads';
            const rec = JSON.parse(sessionStorage.getItem(key) || '{}');
            if (rec.id !== id) { rec.id = id; rec.n = 0; }
            if (rec.n >= 2) return; // máximo 2 recargas por video: evita bucles
            rec.n++;
            sessionStorage.setItem(key, JSON.stringify(rec));
            reloadRequested = true;
            log(`Anuncio sin saltar → recargando (${rec.n}/2)`);
            location.reload();
        } catch (_) {}
    };

    const checkStuck = () => {
        const elapsed = Date.now() - adState.startedAt;
        // Dos informes: a los stuckMs y a los 3×stuckMs (para ver cuánto avanzó el anuncio entre ambos)
        const due = adState.reports === 0 ? CONFIG.stuckMs : CONFIG.stuckMs * 3;
        if (adState.reports < 2 && elapsed >= due) {
            adState.reports++;
            reportStuckAd();
        }
        maybeReloadStuckAd(elapsed);
    };

    const seekToEnd = (video) => {
        const d = video.duration;
        // Sin duración válida, o demasiado larga para ser un anuncio: no tocar
        if (!Number.isFinite(d) || d <= 0 || d > CONFIG.maxAdSeekSeconds) return;
        const target = Math.max(0, d - 0.05);
        // Si ya saltamos antes y el anuncio sigue lejos del final, YouTube revirtió el salto
        if (adState.lastSeekTarget && video.currentTime < adState.lastSeekTarget - 1) adState.seekReverts++;
        if (adState.seeks >= 30) return; // YouTube lo revierte siempre: dejar de pelear
        if (video.currentTime < target) {
            try {
                video.currentTime = target;
                adState.lastSeekTarget = target;
                adState.seeks++;
                log('Ad seekToEnd');
            } catch (_) {}
        }
    };

    const boostRate = (video) => {
        if (adState.rateSets > 0 && video.playbackRate < 4) adState.rateResets++; // alguien la bajó
        if (adState.rateResets > 30) return; // YouTube la restablece siempre: dejar de pelear
        for (const rate of [CONFIG.adPlaybackRate, 8, 4]) {
            if (video.playbackRate >= rate) return;
            try {
                video.playbackRate = rate;
                adState.rateSets++;
                return;
            } catch (_) {}
        }
    };

    const snapshotContentState = (video) => {
        contentState.known = true;
        contentState.muted = video.muted;
        const r = video.playbackRate;
        if (r > 0 && r <= 4) contentState.rate = r;
    };

    const rememberContentState = () => {
        if (adState.active || isAdActive() || !boundVideo) return;
        snapshotContentState(boundVideo);
    };

    const stopAdPoll = () => {
        if (adPollTimer) {
            clearInterval(adPollTimer);
            adPollTimer = null;
        }
    };

    const startAdPoll = () => {
        if (!adPollTimer) adPollTimer = setInterval(handleAdTick, CONFIG.adPollMs);
    };

    const resetAdState = () => {
        adState.active = false;
        adState.wasPlaying = false;
        adState.playAttempted = false;
        adState.reports = 0;
        stopAdPoll();
    };

    const VIDEO_AD_EVENTS = ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'playing', 'seeked', 'ratechange'];
    const VIDEO_STATE_EVENTS = ['ratechange', 'volumechange'];

    const onVideoAdEvent = (e) => {
        if (isAdActive()) handleAdTick();
        else if (e && e.type === 'playing') {
            if (!adState.active) hadContentPlayback = true;
            diagReport();
        }
    };

    const unbindVideo = () => {
        if (!boundVideo) return;
        VIDEO_AD_EVENTS.forEach((e) => boundVideo.removeEventListener(e, onVideoAdEvent));
        VIDEO_STATE_EVENTS.forEach((e) => boundVideo.removeEventListener(e, rememberContentState));
        boundVideo = null;
    };

    const bindVideo = (video) => {
        if (!video || video === boundVideo) return;
        unbindVideo();
        boundVideo = video;
        VIDEO_AD_EVENTS.forEach((e) => video.addEventListener(e, onVideoAdEvent));
        VIDEO_STATE_EVENTS.forEach((e) => video.addEventListener(e, rememberContentState));
        rememberContentState();
    };

    const getVideo = () => {
        if (!player) return null;
        if (boundVideo && boundVideo.isConnected && player.contains(boundVideo)) return boundVideo;
        const video = player.querySelector('video');
        if (video) bindVideo(video);
        return video;
    };

    function handleAdTick() {
        if (!player || !player.isConnected) {
            resetAdState();
            return;
        }
        const video = getVideo();
        if (!video) return;

        if (isAdActive()) {
            const adVideo = pickAdVideo(video);
            if (!adState.active) {
                adState.active = true;
                adState.wasPlaying = !adVideo.paused;
                adState.playAttempted = false;
                if (!contentState.known) snapshotContentState(video);
                diag.ads.clear();
                diag.adEndAt = 0;
                diag.pending = true;
                adState.startedAt = Date.now();
                adState.reports = 0;
                adState.seeks = 0;
                adState.seekReverts = 0;
                adState.lastSeekTarget = 0;
                adState.rateSets = 0;
                adState.rateResets = 0;
                adState.clicks = 0;
                startAdPoll();
                log(`Ad detected | dur=${adVideo.duration} | videos en el player=${player.querySelectorAll('video').length}`);
            }

            if (!adVideo.muted) adVideo.muted = true;

            diagNoteAd(adVideo);
            tryClickSkipButton();
            seekToEnd(adVideo);
            boostRate(adVideo);
            checkStuck();

            if (adVideo.paused && adState.wasPlaying && !adState.playAttempted) {
                adState.playAttempted = true;
                safePlay(adVideo);
            }
        } else if (adState.active) {
            adState.active = false;
            adState.playAttempted = false;
            diag.adEndAt = performance.now();
            stopAdPoll();

            if (video.muted !== contentState.muted) video.muted = contentState.muted;
            if (video.playbackRate !== contentState.rate) {
                try { video.playbackRate = contentState.rate; } catch (_) {}
            }
            if (adState.wasPlaying && video.paused) safePlay(video);
            log('Restored normal playback');
        }
    }

    const resolvePlayer = () =>
        document.querySelector('#movie_player') || document.querySelector('.html5-video-player');

    const setupPlayerObserver = () => {
        setupPopupObserver();

        // Re-resolver siempre: al pasar de Inicio (preview) a /watch el reproductor cambia
        // aunque el anterior siga conectado al DOM.
        const current = resolvePlayer();
        if (current !== player) {
            if (playerObserver) {
                playerObserver.disconnect();
                playerObserver = null;
            }
            unbindVideo();
            resetAdState();
            player = current;
        }
        if (!player) return;

        getVideo();

        if (!playerObserver) {
            playerObserver = new MutationObserver(handleAdTick);
            playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
        }

        handleAdTick();
    };

    // =========================================================================
    // Arranque
    // =========================================================================
    injectStyles();
    window.addEventListener('DOMContentLoaded', () => {
        injectStyles();
        setupPopupObserver();
    }, { once: true });

    window.addEventListener('yt-navigate-start', () => {
        hadContentPlayback = false;
        mismatchReported = false;
        diagReset();
    }, true);

    // Captura (true): llega aunque el evento no burbujee desde document hasta window
    ['yt-navigate-finish', 'yt-page-data-updated'].forEach((name) => {
        window.addEventListener(name, setupPlayerObserver, true);
    });
    window.addEventListener('load', setupPlayerObserver);

    // Vigilante permanente. Si YouTube reemplaza el reproductor (típico en una carga completa,
    // F5) o se pierde un evento, en ≤500 ms se vuelve a enganchar y revisa si hay anuncio.
    // Cuesta casi nada: un querySelector por vuelta.
    setInterval(() => {
        injectStyles();
        setupPlayerObserver();
        hideInterruptionToasts();
        checkAdUiMismatch();
    }, 500);

    log('Script loaded!');
})();

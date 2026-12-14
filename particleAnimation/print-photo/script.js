/**
 * PrintPhoto - メインスクリプト (1ページUI)
 *
 * 透過PNG画像を読み込み、カメラ映像とリアルタイム合成してフレーム付き
 * 写真を生成・保存・共有する。1ページ構成 (3画面遷移なし) で、シャッター
 * ボタンの状態機械 (IDLE/STARTING/LIVE/CAPTURED/ERROR) がカメラ起動・撮影・
 * 再撮影を制御する。プレビュー枠は sticky 追従。
 */

import {
    startCamera,
    stopCamera,
    setActiveStream,
    waitForStreamWithTimeout,
} from './camera.js';

import { renderFrame } from './frame-render.js';

import {
    getCurrentPosition,
    reverseGeocode,
} from './location.js';

import {
    saveThumbnail,
    loadThumbnail,
    getAllThumbnails,
    deleteThumbnail,
} from './storage.js';

import { detectInAppBrowser as detectInAppBrowserFromUserAgent } from './browser-detection.js';
import {
    createHistoryImageDataUrl,
    createTemperatureTintedCanvas,
    getContainedSize,
    validateImageFile,
} from './image-utils.js';

/**
 * 画像を読み込んでCanvasに描画する
 * @param {string} src - DataURL または URL
 * @returns {Promise<HTMLCanvasElement>}
 */
function loadImageToCanvas(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const size = getContainedSize(img.naturalWidth, img.naturalHeight, 4096);
            canvas.width = size.width;
            canvas.height = size.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, size.width, size.height);
            resolve(canvas);
        };
        img.onerror = reject;
        img.src = src;
    });
}

// =====================================
// DOM 要素
// =====================================
const loader = document.getElementById('loader');
const content = document.getElementById('content');

const imageInput = document.getElementById('image-input');
const openHistoryBtn = document.getElementById('open-history-btn');
const historyModal = document.getElementById('history-modal');
const closeHistoryBtn = document.getElementById('btn-close-history');
const thumbnailGrid = document.getElementById('thumbnail-grid');

const photoFrame = document.getElementById('photo-frame');
const placeholder = document.getElementById('placeholder');
const btnShutter = document.getElementById('btn-shutter');
const shutterLabel = document.getElementById('shutter-label');
const shutterIcon = document.getElementById('shutter-icon');
const adjustTile = document.getElementById('adjust-tile');

let videoElement = document.getElementById('camera-video');
const overlayCanvas = document.getElementById('overlay-canvas');
const videoSnapshot = document.getElementById('video-snapshot');
const frameContent = document.getElementById('frame-content');

const brightnessSlider = document.getElementById('brightness-slider');
const contrastSlider = document.getElementById('contrast-slider');
const temperatureSlider = document.getElementById('temperature-slider');

const inputTitle = document.getElementById('input-title');
const inputPhotographer = document.getElementById('input-photographer');
const inputDate = document.getElementById('input-date');
const inputLocation = document.getElementById('input-location');

const locationWarningModal = document.getElementById('location-warning-modal');
const btnCancelWarning = document.getElementById('btn-cancel-warning');
const btnRemoveLocation = document.getElementById('btn-remove-location');
const btnContinueWarning = document.getElementById('btn-continue-warning');

const btnShare = document.getElementById('btn-share');
const btnSavePng = document.getElementById('btn-save-png');

const httpsWarning = document.getElementById('https-warning');
const cameraPermissionGuide = document.getElementById('camera-permission-guide');
const cameraPermissionText = document.getElementById('camera-permission-text');

// =====================================
// シャッターボタン状態機械
// =====================================
const SHUTTER_STATE = {
    IDLE:     { label: 'カメラを起動', icon: 'fa-power-off',  disabled: false },
    STARTING: { label: '起動中…',      icon: 'fa-spinner',    disabled: true  },
    LIVE:     { label: '撮影',         icon: 'fa-camera',     disabled: false },
    CAPTURED: { label: '再撮影',       icon: 'fa-rotate-left',disabled: false },
    ERROR:    { label: 'カメラを起動', icon: 'fa-power-off',  disabled: false },
};

let shutterState = 'IDLE';
let isCaptured = false;
let isImageReady = false;

// 撮影後の最終結果 (2048x1440) を内部に保持。表示はせず保存/共有でのみ利用
let internalResultCanvas = null;
// 撮影後のスライダー操作中は縮小版 (512x361) を保持し、保存/change/click イベント時に最終版を生成
let internalResultThumbnailCanvas = null;
let pendingFullRender = false;
let fullRenderScheduled = false;
const FULL_RENDER_W = 2048;
const FULL_RENDER_H = 1440;
const THUMB_RENDER_W = 512;
const THUMB_RENDER_H = 361; // 64:45 を維持

function setShutterState(next) {
    const cfg = SHUTTER_STATE[next];
    if (!cfg) return;
    shutterState = next;
    shutterLabel.textContent = cfg.label;
    shutterIcon.className = 'fas ' + cfg.icon;
    btnShutter.disabled = cfg.disabled;
    photoFrame.classList.toggle('pp-captured', next === 'CAPTURED');
    photoFrame.classList.toggle('pp-live', next === 'LIVE' || next === 'STARTING');
    placeholder.classList.toggle('hidden', isImageReady || next === 'LIVE' || next === 'STARTING' || next === 'CAPTURED');
    // 撮影後のみ最終アクションを有効化
    const canFinalize = next === 'CAPTURED';
    btnShare.disabled = !canFinalize;
    btnSavePng.disabled = !canFinalize;
}

// =====================================
// 状態
// =====================================
const FA_ICON_USER = '\uF007';
const FA_ICON_CALENDAR = '\uF133';
const FA_ICON_LOCATION = '\uF3C5';
const FA_FONT = '"Font Awesome 6 Free"';
const FA_FONT_WEIGHT = '900';

function formatDateMMDDYYYY(value) {
    if (!value) return '';
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return value;
    return `${m[2]}/${m[3]}/${m[1]}`;
}

let selectedImageDataUrl = null;
let overlayImageCanvas = null; // 透過済み画像

// オーバーレイ変形状態
const overlayTransform = { x: 0, y: 0, scale: 1 };
const MIN_SCALE = 0.2;
const MAX_SCALE = 3.0;

// ドラッグ・ピンチ状態
let isDragging = false;
let dragStart = { x: 0, y: 0 };
let transformStart = { x: 0, y: 0 };
let pinchStartDist = 0;
let pinchStartScale = 1;

// カメラ状態
let cameraPermissionState = 'prompt';
let isCameraActive = false;
let cameraRequestId = 0;

const CAMERA_REQUEST_TIMEOUT_MS = 10000;
const CAMERA_READY_TIMEOUT_MS = 4000;
const ADJUST_OPEN_KEY = 'pp_adjust_open';

// =====================================
// ユーティリティ
// =====================================
function isLoopbackHost(hostname) {
    return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

function isSecureDeviceContext() {
    return window.isSecureContext || window.location.protocol === 'https:' || isLoopbackHost(window.location.hostname);
}

function createCameraError(name, message) {
    const err = new Error(message);
    err.name = name;
    return err;
}

function invalidateCameraRequest() {
    cameraRequestId += 1;
}

function getVideoTrackCount(video) {
    return video?.srcObject?.getVideoTracks?.().length ?? 0;
}

function hasRenderableVideoFrame(video) {
    return !!video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

function getCameraPreflightMessage() {
    const inAppBrowser = detectInAppBrowser();
    if (inAppBrowser) {
        return '【' + inAppBrowser + '】アプリ内ブラウザではカメラ機能が使用できません。Safari または Chrome の「本体」でこのページを開いてください。（アプリ内の「⋯」メニューから「ブラウザで開く」を選んでください）';
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return 'お使いのブラウザはカメラ機能に対応していません。Safari / Chrome / Edge をお試しください。';
    }
    if (!isSecureDeviceContext()) {
        return 'カメラを使うにはHTTPS接続が必要です。現在: ' + window.location.protocol + '//' + window.location.host;
    }
    if (!isCameraAllowedByPolicy()) {
        return 'このサイトのHTTPヘッダー（Permissions-Policy）でカメラがブロックされている可能性があります。サーバー設定を確認してください。';
    }
    return null;
}

async function waitForVideoReady(videoElement, timeoutMs = CAMERA_READY_TIMEOUT_MS) {
    if (!videoElement?.srcObject) return false;
    if (hasRenderableVideoFrame(videoElement) || getVideoTrackCount(videoElement) === 0) return true;

    return new Promise((resolve) => {
        let settled = false;
        let timeoutId = null;
        const finish = (ready) => {
            if (settled) return;
            settled = true;
            if (timeoutId) clearTimeout(timeoutId);
            ['loadedmetadata', 'loadeddata', 'canplay', 'playing'].forEach(eventName => {
                videoElement.removeEventListener(eventName, onReady);
            });
            resolve(ready);
        };
        const onReady = () => {
            if (hasRenderableVideoFrame(videoElement) || getVideoTrackCount(videoElement) === 0) {
                finish(true);
            }
        };
        ['loadedmetadata', 'loadeddata', 'canplay', 'playing'].forEach(eventName => {
            videoElement.addEventListener(eventName, onReady);
        });
        timeoutId = setTimeout(() => {
            finish(hasRenderableVideoFrame(videoElement) || getVideoTrackCount(videoElement) === 0);
        }, timeoutMs);
    });
}

async function startCameraSession() {
    hideCameraGuide();

    const requestId = ++cameraRequestId;
    addDebugLog('camera-start-request', { requestId });

    // テスト/特殊用途: video 要素に既に stream が注入されている場合は
    // getUserMedia を経由せずそのまま使う (E2E でモック stream を使うため)
    if (videoElement.srcObject instanceof MediaStream) {
        const existing = videoElement.srcObject;
        setActiveStream(existing);
        isCameraActive = true;
        onCameraSuccess(existing);
        // video メタデータ待ち (短時間)
        try {
            if (videoElement.readyState < 2) {
                await new Promise((resolve) => {
                    let done = false;
                    const finish = () => { if (!done) { done = true; resolve(); } };
                    const handler = () => { if (videoElement.readyState >= 2) finish(); };
                    ['loadedmetadata', 'loadeddata', 'canplay', 'playing'].forEach(ev => {
                        videoElement.addEventListener(ev, handler, { once: true });
                    });
                    setTimeout(finish, 1500);
                });
            }
        } catch (e) { /* noop */ }
        return true;
    }

    const isCurrentRequest = () => requestId === cameraRequestId;
    const streamPromise = startCamera(videoElement, { isCurrent: isCurrentRequest });
    const stream = await waitForStreamWithTimeout(streamPromise, {
        timeoutMs: CAMERA_REQUEST_TIMEOUT_MS,
        isCurrent: isCurrentRequest,
        onTimeout: () => {
            if (isCurrentRequest()) invalidateCameraRequest();
        },
        onDiscard: discardedStream => {
            if (videoElement.srcObject === discardedStream) videoElement.srcObject = null;
            setActiveStream(null);
        },
    });

    onCameraSuccess(stream);

    const ready = await waitForVideoReady(videoElement);
    if (requestId !== cameraRequestId) {
        return false;
    }

    if (!ready) {
        stopCameraInternal(true);
        throw createCameraError('NotReadableError', 'カメラ映像の準備が完了しませんでした。');
    }

    addDebugLog('camera-start-ready', {
        requestId,
        readyState: videoElement.readyState,
        videoSize: { w: videoElement.videoWidth, h: videoElement.videoHeight },
        trackCount: getVideoTrackCount(videoElement),
    });
    return true;
}

/**
 * カメラストリームを停止し、videoElement を解放する。
 * 撮影成功時は resetElement=true で video 要素を再作成（iOS Safari 安定性のため）。
 */
function stopCameraInternal(resetElement = false) {
    invalidateCameraRequest();
    addDebugLog('stopCameraInternal', {
        before: {
            resetElement,
            srcObject: !!videoElement.srcObject,
            isCameraActive,
        },
    });

    try {
        if (videoElement.srcObject) {
            videoElement.pause();
            videoElement.srcObject.getTracks().forEach(track => {
                try {
                    track.enabled = false;
                    track.stop();
                } catch (e) {
                    addDebugLog('track-stop-error', { label: track.label, error: e.message });
                }
            });
            videoElement.srcObject = null;
        }
        videoElement.removeAttribute('src');
        videoElement.load();
        stopCamera();
        isCameraActive = false;

        if (resetElement) {
            const parent = videoElement.parentNode;
            if (parent && parent.contains(videoElement)) {
                const nextSibling = videoElement.nextSibling;
                const oldId = videoElement.id;
                const oldClass = videoElement.className;
                parent.removeChild(videoElement);
                const newVideo = document.createElement('video');
                newVideo.id = oldId;
                newVideo.className = oldClass;
                newVideo.autoplay = true;
                newVideo.playsInline = true;
                newVideo.muted = true;
                newVideo.setAttribute('webkit-playsinline', '');
                if (nextSibling) {
                    parent.insertBefore(newVideo, nextSibling);
                } else {
                    parent.appendChild(newVideo);
                }
                videoElement = newVideo;
            }
        }
    } catch (e) {
        addDebugLog('stopCameraInternal-error', { message: e.message, stack: e.stack });
    }
}

// デバッグログ蓄積
const debugLogs = [];
let gitCommitHash = 'unknown';

function addDebugLog(label, data) {
    const ts = new Date().toISOString();
    const hash = gitCommitHash || 'unknown';
    try {
        const entry = `[${hash}] [${ts}] [${label}] ${JSON.stringify(data, null, 2)}`;
        debugLogs.push(entry);
        console.log(entry);
    } catch (e) {
        console.error(`[${hash}] [${ts}] [addDebugLog-error]`, e, { label, data });
    }
}

async function copyDebugLogs() {
    if (debugLogs.length === 0) {
        showToast('ログがありません');
        return;
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
        showToast('このブラウザではコピーできません');
        return;
    }
    try {
        await navigator.clipboard.writeText(debugLogs.join('\n'));
        showToast('デバッグログをコピーしました');
    } catch (e) {
        showToast('コピーに失敗しました');
    }
}

// =====================================
// 初期化
// =====================================
function init() {
    addDebugLog('init-start', { ua: navigator.userAgent.slice(0, 80) });
    try {
        setTimeout(() => {
            try {
                loader.style.opacity = '0';
                setTimeout(() => {
                    try {
                        loader.style.display = 'none';
                        content.style.display = 'flex';
                        content.classList.add('fade-in-up');
                    } catch (e) {
                        addDebugLog('init-loader-error', { message: e.message });
                    }
                }, 500);
            } catch (e) {
                addDebugLog('init-opacity-error', { message: e.message });
            }
        }, 800);

        inputDate.value = getTodayStr();
        restoreFormState();
        syncFrameTextLayer();
        restoreThumbnails();
        checkEnvironment();
        restoreAdjustState();
        bindEvents();
        watchFrameResize();
        loadGitCommit();
        setShutterState('IDLE');
        addDebugLog('init-complete', {});
    } catch (e) {
        addDebugLog('init-error', { message: e.message, stack: e.stack });
        console.error('[PrintPhoto] init error:', e);
    }
}

// =====================================
// Git コミットハッシュ表示
// =====================================
async function loadGitCommit() {
    try {
        const response = await fetch('version.json');
        if (!response.ok) return;
        const data = await response.json();
        gitCommitHash = data.commit || 'unknown';
        const el = document.getElementById('git-commit');
        if (el && data.commit) {
            el.textContent = `commit: ${data.commit}`;
        }
    } catch (e) {
        // ignore
    }
}

// =====================================
// 環境チェック
// =====================================
function checkEnvironment() {
    const isSecure = isSecureDeviceContext();
    if (!isSecure) {
        httpsWarning.style.display = 'block';
        httpsWarning.querySelector('p').innerHTML =
            '<i class="fas fa-lock" aria-hidden="true"></i> ' +
            'カメラを使うには<strong>HTTPS</strong>接続が必要です。<br>' +
            '現在: ' + window.location.protocol + '//' + window.location.host;
    } else {
        httpsWarning.style.display = 'none';
    }

    if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: 'camera' })
            .then((status) => {
                cameraPermissionState = status.state;
                status.onchange = () => {
                    cameraPermissionState = status.state;
                    if (status.state === 'granted') {
                        hideCameraGuide();
                    }
                };
            })
            .catch(() => {
                cameraPermissionState = 'unknown';
            });
    }
}

function showCameraGuide(message) {
    cameraPermissionGuide.style.display = 'block';
    cameraPermissionText.textContent = message;
}

function hideCameraGuide() {
    cameraPermissionGuide.style.display = 'none';
}

// =====================================
// 入力画像調整 折りたたみ状態
// =====================================
function restoreAdjustState() {
    try {
        if (localStorage.getItem(ADJUST_OPEN_KEY) === '1') {
            adjustTile.setAttribute('open', '');
        }
    } catch (e) {
        // ignore
    }
}

// =====================================
// イベントバインディング
// =====================================
function bindEvents() {
    imageInput.addEventListener('change', handleFileSelect);
    openHistoryBtn.addEventListener('click', openHistoryModal);
    closeHistoryBtn.addEventListener('click', closeHistoryModal);
    historyModal.querySelector('.modal-overlay').addEventListener('click', closeHistoryModal);
    locationWarningModal.querySelector('.modal-overlay').addEventListener('click', hideLocationWarning);
    document.addEventListener('keydown', handleModalKeydown);

    btnShutter.addEventListener('click', handleShutterClick);

    adjustTile.addEventListener('toggle', () => {
        try {
            localStorage.setItem(ADJUST_OPEN_KEY, adjustTile.open ? '1' : '0');
        } catch (e) {
            // ignore
        }
    });

    // メタ入力 → プレビュー再描画 + 撮影後ならresultCanvas再描画
    [inputTitle, inputPhotographer, inputDate, inputLocation].forEach(el => {
        el.addEventListener('input', () => {
            syncFrameTextLayer();
            saveFormState();
            if (isCaptured) {
                renderResultFromState();
            }
        });
    });

    // 露光/色温度調整（撮影後も有効）
    brightnessSlider.addEventListener('input', onExposureInput);
    contrastSlider.addEventListener('input', onExposureInput);
    temperatureSlider.addEventListener('input', onExposureInput);
    // スライダーから手を離した/change確定時に最終 2048x1440 を即時生成
    const finalizeOnCommit = () => {
        if (!isCaptured) return;
        try {
            internalResultCanvas = renderFrame({
                ...buildRenderOptions(),
                outputWidth: FULL_RENDER_W,
                outputHeight: FULL_RENDER_H,
            });
            pendingFullRender = false;
            addDebugLog('slider-commit-full-render', {});
        } catch (e) {
            addDebugLog('slider-commit-error', { message: e.message });
        }
    };
    [brightnessSlider, contrastSlider, temperatureSlider].forEach(s => {
        s.addEventListener('change', finalizeOnCommit);
    });

    // ドラッグ・ピンチ
    overlayCanvas.addEventListener('pointerdown', handlePointerDown);
    overlayCanvas.addEventListener('pointermove', handlePointerMove);
    overlayCanvas.addEventListener('pointerup', handlePointerUp);
    overlayCanvas.addEventListener('pointercancel', handlePointerUp);

    overlayCanvas.addEventListener('touchstart', handleTouchStart, { passive: false });
    overlayCanvas.addEventListener('touchmove', handleTouchMove, { passive: false });
    overlayCanvas.addEventListener('touchend', handleTouchEnd);

    // ワーニング
    btnCancelWarning.addEventListener('click', hideLocationWarning);
    btnRemoveLocation.addEventListener('click', () => {
        inputLocation.value = '';
        syncFrameTextLayer();
        saveFormState();
        if (isCaptured) {
            internalResultCanvas = renderFrame({
                ...buildRenderOptions(),
                outputWidth: FULL_RENDER_W,
                outputHeight: FULL_RENDER_H,
            });
            internalResultThumbnailCanvas = null;
            pendingFullRender = false;
        }
        hideLocationWarning();
        proceedWithAction();
    });
    btnContinueWarning.addEventListener('click', () => {
        hideLocationWarning();
        proceedWithAction();
    });

    btnSavePng.addEventListener('click', () => handleActionWithWarning('save'));
    btnShare.addEventListener('click', () => handleActionWithWarning('share'));

    // 位置情報
    document.getElementById('btn-get-location').addEventListener('click', handleGetLocation);

    // デバッグログコピー
    const btnCopyDebug = document.getElementById('btn-copy-debug');
    if (btnCopyDebug) {
        btnCopyDebug.addEventListener('click', () => {
            void copyDebugLogs();
        });
    }

    // ページ非表示でカメラ停止
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && isCameraActive) {
            stopCameraInternal();
            if (shutterState === 'LIVE' || shutterState === 'STARTING') {
                setShutterState('IDLE');
            }
            addDebugLog('visibilitychange', { action: 'stop-camera', reason: 'page-hidden' });
        }
    });
    window.addEventListener('pagehide', () => {
        if (isCameraActive) {
            stopCameraInternal();
        }
    });
}

// =====================================
// アプリ内ブラウザ検出
// =====================================
function detectInAppBrowser() {
    return detectInAppBrowserFromUserAgent(navigator.userAgent || '', navigator.standalone);
}

function isCameraAllowedByPolicy() {
    if (document.featurePolicy && document.featurePolicy.allowsFeature) {
        try { return document.featurePolicy.allowsFeature('camera'); } catch (e) { return true; }
    }
    if (document.permissionsPolicy && document.permissionsPolicy.allowsFeature) {
        try { return document.permissionsPolicy.allowsFeature('camera'); } catch (e) { return true; }
    }
    return true;
}

function onCameraSuccess(stream) {
    setActiveStream(stream);
    isCameraActive = true;
    hideCameraGuide();
    addDebugLog('camera-success', {
        readyState: videoElement.readyState,
        trackCount: stream?.getVideoTracks?.().length ?? 0,
    });
}

function onCameraError(err) {
    console.error('[PrintPhoto] Camera error:', err.name, err.message);
    isCameraActive = false;

    const ua = navigator.userAgent;
    const isIOS = /iPad|iPhone|iPod/.test(ua);
    const isAndroid = /Android/.test(ua);

    if (err.name === 'NotAllowedError') {
        let guide = '';
        if (isIOS) {
            guide = '【iOS】カメラへのアクセスが拒否されました。iPhoneの「設定」→「Safari」→「カメラ」→このサイトを「許可」に変更してください。変更後はSafariのタブを閉じて再度開いてください。';
        } else if (isAndroid) {
            guide = '【Android】カメラへのアクセスが拒否されました。Chromeのメニュー(︙)→「設定」→「サイトの設定」→「カメラ」でこのサイトを許可してください。';
        } else {
            guide = 'カメラへのアクセスが拒否されました。アドレスバー横のカメラアイコンをクリックして許可してください。';
        }
        showCameraGuide(guide);
    } else if (err.name === 'NotFoundError') {
        showCameraGuide('カメラが見つかりません。別のデバイスでお試しください。');
    } else if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
        showCameraGuide('カメラが他のアプリで使用中です。他のアプリを閉じてから再試行してください。');
    } else if (err.name === 'TimeoutError') {
        let guide = 'カメラの要求がブラウザに無視されました。以下を確認してください：\n';
        guide += '1. このページを「Safari」または「Chrome」の本体で開いているか（LINEやInstagram内のブラウザでは動作しません）\n';
        guide += '2. サーバーのHTTPヘッダー（Permissions-Policy）でカメラがブロックされていないか\n';
        guide += '3. iOSの「設定」→「Safari」→「カメラ」が全てのサイトで「拒否」になっていないか';
        showCameraGuide(guide);
    } else {
        showCameraGuide('カメラの起動に失敗しました（' + err.name + '）。ページを再読み込みしてお試しください。');
    }
}

// =====================================
// 露光調整
// =====================================
function onExposureInput() {
    redrawOverlayCanvas();
    if (isCaptured) {
        renderResultFromState();
    }
}

// プレビュー用に縮めた重ね画像 (元画像と大きさが同じ間は使い回す)
let overlayPreviewCache = null;

function getOverlayPreviewSource(targetW, targetH) {
    const src = overlayImageCanvas;
    const w = Math.max(1, Math.round(targetW));
    const h = Math.max(1, Math.round(targetH));
    if (src.width <= w && src.height <= h) return src;
    if (overlayPreviewCache && overlayPreviewCache.src === src
        && overlayPreviewCache.canvas.width === w && overlayPreviewCache.canvas.height === h) {
        return overlayPreviewCache.canvas;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const pctx = canvas.getContext('2d');
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(src, 0, 0, w, h);
    overlayPreviewCache = { src, canvas };
    return canvas;
}

function getOverlayPixelRatio() {
    // 高解像度画面でぼやけないよう、canvas の画素数を CSS サイズ×devicePixelRatio にする (上限 3)
    const dpr = Number(window.devicePixelRatio) || 1;
    return Math.min(3, Math.max(1, dpr));
}

function redrawOverlayCanvas() {
    const dpr = getOverlayPixelRatio();
    if (!overlayImageCanvas) {
        const ctx = overlayCanvas.getContext('2d');
        overlayCanvas.width = Math.round((frameContent?.offsetWidth || 1) * dpr);
        overlayCanvas.height = Math.round((frameContent?.offsetHeight || 1) * dpr);
        ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
        applyOverlayTransform();
        return;
    }

    const cssW = frameContent ? frameContent.offsetWidth : overlayImageCanvas.width;
    const cssH = frameContent ? frameContent.offsetHeight : overlayImageCanvas.height;

    const ctx = overlayCanvas.getContext('2d');
    overlayCanvas.width = Math.round(cssW * dpr);
    overlayCanvas.height = Math.round(cssH * dpr);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    // 以降は CSS ピクセル座標で描く
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const brightness = parseInt(brightnessSlider.value, 10);
    const contrast = parseInt(contrastSlider.value, 10);
    const temperature = parseInt(temperatureSlider.value, 10);

    if (brightness !== 100 || contrast !== 100) {
        const filterParts = [];
        if (brightness !== 100) filterParts.push(`brightness(${brightness}%)`);
        if (contrast !== 100) filterParts.push(`contrast(${contrast}%)`);
        ctx.filter = filterParts.join(' ');
    }

    // 色温度は色を乗算した画像に差し替える (hue-rotate だと肌が緑になるため)
    // 画素ごとに色を掛けるので、表示に要る大きさまで縮めた画像に掛けて軽くする
    const fitScale = Math.min(cssW / overlayImageCanvas.width, cssH / overlayImageCanvas.height);
    const drawW = overlayImageCanvas.width * fitScale;
    const drawH = overlayImageCanvas.height * fitScale;
    const preview = getOverlayPreviewSource(drawW * dpr, drawH * dpr);
    const source = createTemperatureTintedCanvas(preview, temperature);
    ctx.drawImage(source, 0, 0, drawW, drawH);

    ctx.filter = 'none';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    applyOverlayTransform();
}

// =====================================
// 画面の回転・幅の変化
// - 枠の大きさが変わったら、重ねた画像を描き直し、位置を新しい大きさに合わせて伸縮する
// =====================================
let lastFrameContentSize = null;
let frameResizeScheduled = false;

function handleFrameResize() {
    frameResizeScheduled = false;
    const w = frameContent ? frameContent.offsetWidth : 0;
    const h = frameContent ? frameContent.offsetHeight : 0;
    if (!w || !h) return; // 非表示中 (ローディング中など) は何もしない

    const prev = lastFrameContentSize;
    lastFrameContentSize = { w, h };
    if (!prev || (prev.w === w && prev.h === h)) {
        if (!prev) redrawOverlayCanvas();
        return;
    }

    overlayTransform.x *= w / prev.w;
    overlayTransform.y *= h / prev.h;
    redrawOverlayCanvas();
    if (isCaptured) renderResultFromState();
    addDebugLog('frame-resize', { from: prev, to: lastFrameContentSize });
}

function scheduleFrameResize() {
    if (frameResizeScheduled) return;
    frameResizeScheduled = true;
    requestAnimationFrame(handleFrameResize);
}

function watchFrameResize() {
    if (typeof ResizeObserver === 'function' && frameContent) {
        new ResizeObserver(scheduleFrameResize).observe(frameContent);
    }
    window.addEventListener('resize', scheduleFrameResize);
    window.addEventListener('orientationchange', scheduleFrameResize);
}

// =====================================
// 画像選択（ファイル / 履歴共通）
// =====================================
async function handleFileSelect(e) {
    const file = e.target.files[0];
    if (!file) return;
    const validation = validateImageFile(file);
    if (!validation.valid) {
        showToast(validation.message);
        imageInput.value = '';
        return;
    }
    const reader = new FileReader();
    reader.onload = async (ev) => {
        await applyImage(ev.target.result, true);
    };
    reader.readAsDataURL(file);
}

async function applyImage(dataUrl, saveHistory) {
    try {
        selectedImageDataUrl = dataUrl;
        isImageReady = true;
        overlayImageCanvas = await loadImageToCanvas(dataUrl);
        redrawOverlayCanvas();
        showToast('透過画像を読み込みました');

        if (saveHistory) {
            try {
                await saveThumbnail(createHistoryImageDataUrl(overlayImageCanvas), dataUrl);
                await restoreThumbnails();
            } catch (e) {
                console.warn('History save failed:', e);
            }
        }

        if (shutterState === 'IDLE' || shutterState === 'ERROR') {
            setShutterState('IDLE');
        } else if (shutterState === 'CAPTURED') {
            setShutterState('IDLE');
            isCaptured = false;
            internalResultCanvas = null;
            internalResultThumbnailCanvas = null;
            pendingFullRender = false;
            // videoSnapshot もクリアして再撮影時に新規フレームをコピーさせる
            const sCtx = videoSnapshot.getContext('2d');
            videoSnapshot.width = 0;
            videoSnapshot.height = 0;
            sCtx.clearRect(0, 0, videoSnapshot.width, videoSnapshot.height);
        }
    } catch (err) {
        console.error('Image load failed:', err);
        showToast('画像の読み込みに失敗しました');
    }
}

// =====================================
// オーバーレイ変形適用
// =====================================
function applyOverlayTransform() {
    overlayCanvas.style.transform = `translate(${overlayTransform.x}px, ${overlayTransform.y}px) scale(${overlayTransform.scale})`;
    overlayCanvas.style.transformOrigin = '0 0';
}

// =====================================
// ドラッグ・ピンチ
// =====================================
function handlePointerDown(e) {
    if (e.pointerType === 'touch' && e.isPrimary === false) return;
    isDragging = true;
    dragStart = { x: e.clientX, y: e.clientY };
    transformStart = { x: overlayTransform.x, y: overlayTransform.y };
    overlayCanvas.setPointerCapture(e.pointerId);
}

function handlePointerMove(e) {
    if (!isDragging) return;
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    overlayTransform.x = transformStart.x + dx;
    overlayTransform.y = transformStart.y + dy;
    applyOverlayTransform();
    if (isCaptured) scheduleFullRender();
}

function handlePointerUp() {
    isDragging = false;
}

function handleTouchStart(e) {
    if (e.touches.length === 2) {
        isDragging = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.sqrt(dx * dx + dy * dy);
        pinchStartScale = overlayTransform.scale;
    }
}

function handleTouchMove(e) {
    if (e.touches.length === 2) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (pinchStartDist > 0) {
            const newScale = pinchStartScale * (dist / pinchStartDist);
            overlayTransform.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, newScale));
            applyOverlayTransform();
            if (isCaptured) scheduleFullRender();
        }
    }
}

function handleTouchEnd(e) {
    if (e.touches.length < 2) {
        pinchStartDist = 0;
    }
}

// =====================================
// シャッターボタン click
// =====================================
function handleShutterClick() {
    if (shutterState === 'IDLE' || shutterState === 'ERROR') {
        void startCameraFromShutter();
    } else if (shutterState === 'LIVE') {
        void takePicture();
    } else if (shutterState === 'CAPTURED') {
        void retakePicture();
    }
}

async function startCameraFromShutter() {
    setShutterState('STARTING');
    const preflightMessage = getCameraPreflightMessage();
    if (preflightMessage) {
        showCameraGuide(preflightMessage);
        setShutterState('ERROR');
        return;
    }
    try {
        const started = await startCameraSession();
        if (started) setShutterState('LIVE');
    } catch (err) {
        if (err.name !== 'AbortError') onCameraError(err);
        setShutterState('ERROR');
    }
}

async function takePicture() {
    if (!videoElement.srcObject) {
        showToast('カメラが起動していません');
        return;
    }
    const videoReady = await waitForVideoReady(videoElement);
    if (!videoReady) {
        showToast('カメラの準備が完了してから再度お試しください');
        return;
    }

    try {
        // video 要素を一時停止して現在のフレームを固定
        try { videoElement.pause(); } catch (e) { /* noop */ }

        const overlayCssWidth = frameContent ? frameContent.offsetWidth : overlayCanvas.width;
        const overlayCssHeight = frameContent ? frameContent.offsetHeight : overlayCanvas.height;
        const bgDisplayW = videoElement.clientWidth || (frameContent ? frameContent.offsetWidth : 0);
        const bgDisplayH = videoElement.clientHeight || (frameContent ? frameContent.offsetHeight : 0);

        addDebugLog('takePicture-start', {
            isPortrait: window.innerHeight > window.innerWidth,
            videoReadyState: videoElement.readyState,
            videoSize: { w: videoElement.videoWidth, h: videoElement.videoHeight },
            frameContent: { w: bgDisplayW, h: bgDisplayH },
            overlaySize: overlayImageCanvas ? { w: overlayImageCanvas.width, h: overlayImageCanvas.height } : null,
        });

        const metaSize = Math.round(28);
        if (document.fonts && document.fonts.load) {
            try {
                await document.fonts.load(`${FA_FONT_WEIGHT} ${metaSize}px ${FA_FONT}`);
            } catch (e) { /* noop */ }
        }

        // 撮影時点の video フレームをスナップショット canvas にコピー。
        // video 要素はその後 stopCameraInternal(true) で再作成されるため、
        // 確定フレームをコピーして残しておく必要がある。
        const snapshotW = videoElement.videoWidth || bgDisplayW || 1920;
        const snapshotH = videoElement.videoHeight || bgDisplayH || 1080;
        if (videoSnapshot.width !== snapshotW || videoSnapshot.height !== snapshotH) {
            videoSnapshot.width = snapshotW;
            videoSnapshot.height = snapshotH;
        }
        const snapCtx = videoSnapshot.getContext('2d');
        snapCtx.clearRect(0, 0, snapshotW, snapshotH);
        if (hasRenderableVideoFrame(videoElement) && videoElement.videoWidth > 0) {
            snapCtx.drawImage(videoElement, 0, 0, snapshotW, snapshotH);
        } else {
            // フレームが取れない場合 (captureStream が videoWidth 0 を返すケース等)、
            // 黒背景で代用
            snapCtx.fillStyle = '#000000';
            snapCtx.fillRect(0, 0, snapshotW, snapshotH);
        }
        addDebugLog('takePicture-snapshot', {
            videoSize: { w: videoElement.videoWidth, h: videoElement.videoHeight },
            snapW: snapshotW, snapH: snapshotH,
            snapCenterPixel: (() => {
                const p = snapCtx.getImageData(Math.floor(snapshotW / 2), Math.floor(snapshotH / 2), 1, 1).data;
                return [p[0], p[1], p[2], p[3]];
            })(),
        });

        // 内部キャンバス (2048x1440) を生成。画面には出さず保存/共有でのみ使用
        // 背景には videoSnapshot を使う。video 要素は stopCameraInternal で破棄されるため
        internalResultCanvas = renderFrame({
            background: videoSnapshot,
            backgroundDisplayWidth: bgDisplayW,
            backgroundDisplayHeight: bgDisplayH,
            overlay: overlayImageCanvas,
            overlayTransform: overlayTransform,
            overlayCssWidth: overlayCssWidth,
            overlayCssHeight: overlayCssHeight,
            title: inputTitle.value,
            photographer: inputPhotographer.value,
            date: inputDate.value,
            location: inputLocation.value,
            brightness: parseInt(brightnessSlider.value, 10),
            contrast: parseInt(contrastSlider.value, 10),
            saturation: 100,
            temperature: parseInt(temperatureSlider.value, 10),
        });
        internalResultThumbnailCanvas = null; // 撮影時は最終版が最新
        pendingFullRender = false;
        fullRenderScheduled = false;
        isCaptured = true;
        syncFrameTextLayer();
        stopCameraInternal(true);
        setShutterState('CAPTURED');
        addDebugLog('takePicture-complete', { resultCanvas: { w: internalResultCanvas.width, h: internalResultCanvas.height } });
    } catch (err) {
        addDebugLog('takePicture-error', { message: err.message, stack: err.stack });
        showToast('撮影中にエラーが発生しました');
        console.error('[PrintPhoto] takePicture error:', err);
    }
}

async function retakePicture() {
    isCaptured = false;
    internalResultCanvas = null;
    internalResultThumbnailCanvas = null;
    pendingFullRender = false;
    fullRenderScheduled = false;
    // videoSnapshot をクリア
    const sCtx = videoSnapshot.getContext('2d');
    videoSnapshot.width = 0;
    videoSnapshot.height = 0;
    sCtx.clearRect(0, 0, videoSnapshot.width, videoSnapshot.height);
    setShutterState('STARTING');
    const preflightMessage = getCameraPreflightMessage();
    if (preflightMessage) {
        showCameraGuide(preflightMessage);
        setShutterState('ERROR');
        return;
    }
    try {
        const started = await startCameraSession();
        if (started) setShutterState('LIVE');
    } catch (err) {
        if (err.name !== 'AbortError') onCameraError(err);
        setShutterState('ERROR');
    }
}

// =====================================
// 撮影後の内部キャンバス再描画
// - スライダー操作中は縮小版 (512x361) を即時生成
// - 最終 2048x1440 は change/click/保存 ボタン押下時に rAF で生成
// =====================================
function renderResultFromState() {
    if (!isCaptured) return;
    renderResultThumbnail();
    scheduleFullRender();
}

function buildRenderOptions() {
    const overlayCssWidth = frameContent ? frameContent.offsetWidth : overlayCanvas.width;
    const overlayCssHeight = frameContent ? frameContent.offsetHeight : overlayCanvas.height;
    const bgDisplayW = videoElement.clientWidth || (frameContent ? frameContent.offsetWidth : 0);
    const bgDisplayH = videoElement.clientHeight || (frameContent ? frameContent.offsetHeight : 0);
    return {
        // 撮影後の再描画でも videoSnapshot を背景に使い、絵エリアに
        // カメラ映像が残るようにする (背景 null だと真っ黒になる)
        background: videoSnapshot && videoSnapshot.width > 0 ? videoSnapshot : null,
        backgroundDisplayWidth: bgDisplayW,
        backgroundDisplayHeight: bgDisplayH,
        overlay: overlayImageCanvas,
        overlayTransform: overlayTransform,
        overlayCssWidth,
        overlayCssHeight,
        title: inputTitle.value,
        photographer: inputPhotographer.value,
        date: inputDate.value,
        location: inputLocation.value,
        brightness: parseInt(brightnessSlider.value, 10),
        contrast: parseInt(contrastSlider.value, 10),
        saturation: 100,
        temperature: parseInt(temperatureSlider.value, 10),
    };
}

function renderResultThumbnail() {
    try {
        internalResultThumbnailCanvas = renderFrame({
            ...buildRenderOptions(),
            outputWidth: THUMB_RENDER_W,
            outputHeight: THUMB_RENDER_H,
        });
    } catch (e) {
        addDebugLog('renderResultThumbnail-error', { message: e.message });
    }
}

function scheduleFullRender() {
    pendingFullRender = true;
    if (fullRenderScheduled) return;
    fullRenderScheduled = true;
    requestAnimationFrame(() => {
        fullRenderScheduled = false;
        if (!pendingFullRender) return;
        if (!isCaptured) return;
        try {
            internalResultCanvas = renderFrame({
                ...buildRenderOptions(),
                outputWidth: FULL_RENDER_W,
                outputHeight: FULL_RENDER_H,
            });
            pendingFullRender = false;
            addDebugLog('renderResultFull-complete', { w: internalResultCanvas.width, h: internalResultCanvas.height });
        } catch (e) {
            addDebugLog('renderResultFull-error', { message: e.message });
        }
    });
}

// =====================================
// フレームテキストレイヤー同期
// =====================================
function syncFrameTextLayer() {
    document.getElementById('frame-title').textContent = inputTitle.value;
    const photographerEl = document.getElementById('frame-photographer');
    photographerEl.querySelector('.meta-text').textContent = inputPhotographer.value;
    photographerEl.style.display = inputPhotographer.value ? '' : 'none';
    const dateLocEl = document.getElementById('frame-date-location');
    dateLocEl.querySelector('.meta-date-text').textContent = formatDateMMDDYYYY(inputDate.value);
    dateLocEl.querySelector('.meta-loc-text').textContent = inputLocation.value;
    // 場所が空のときは場所アイコンも隠す (保存画像と同じ見え方にする)
    const locIcon = dateLocEl.querySelector('.fa-location-dot');
    if (locIcon) locIcon.style.display = inputLocation.value ? '' : 'none';
    dateLocEl.style.display = (inputDate.value || inputLocation.value) ? '' : 'none';
}

// =====================================
// 日付ユーティリティ
// =====================================
function getTodayStr() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

// =====================================
// ローカルストレージ（テキスト系）
// =====================================
const STORAGE_KEY = 'pp_state';

// 日付と場所は撮影ごとの情報なので保存しない (次に開いたとき、日付は今日・場所は空から始める)
function saveFormState() {
    const state = {
        title: inputTitle.value,
        photographer: inputPhotographer.value,
    };
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        return true;
    } catch (error) {
        addDebugLog('form-state-save-failed', { name: error.name, message: error.message });
        return false;
    }
}

function restoreFormState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const state = JSON.parse(raw);
        if (state.title) inputTitle.value = state.title;
        if (state.photographer) inputPhotographer.value = state.photographer;
        // 以前の版が保存した date / location は使わない。次の保存で消える。
    } catch (e) {
        console.warn('Failed to restore form state:', e);
    }
}

// =====================================
// 履歴モーダル
// =====================================
const modalTriggers = new WeakMap();

function getFocusableElements(modal) {
    return Array.from(modal.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(element => !element.hidden && element.offsetParent !== null);
}

function showModal(modal, initialFocus) {
    modalTriggers.set(modal, document.activeElement);
    modal.style.display = 'flex';
    requestAnimationFrame(() => {
        if (modal.contains(document.activeElement)) return;
        const target = initialFocus || getFocusableElements(modal)[0];
        target?.focus();
    });
}

function closeModal(modal) {
    modal.style.display = 'none';
    const trigger = modalTriggers.get(modal);
    modalTriggers.delete(modal);
    if (trigger?.isConnected) trigger.focus();
}

function getOpenModal() {
    return [locationWarningModal, historyModal].find(modal => modal.style.display !== 'none') || null;
}

function handleModalKeydown(event) {
    const modal = getOpenModal();
    if (!modal) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        if (modal === locationWarningModal) hideLocationWarning();
        else closeHistoryModal();
        return;
    }
    if (event.key !== 'Tab') return;

    const focusable = getFocusableElements(modal);
    if (focusable.length === 0) {
        event.preventDefault();
        return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
}

function openHistoryModal() {
    restoreThumbnails();
    showModal(historyModal, closeHistoryBtn);
}

function closeHistoryModal() {
    closeModal(historyModal);
}

// =====================================
// ワーニングモーダル
// =====================================
let pendingAction = null;

function handleActionWithWarning(action) {
    pendingAction = action;
    if (inputLocation.value.trim()) {
        showLocationWarning();
    } else {
        proceedWithAction();
    }
}

function showLocationWarning() {
    showModal(locationWarningModal, btnCancelWarning);
}

function hideLocationWarning() {
    closeModal(locationWarningModal);
}

function proceedWithAction() {
    switch (pendingAction) {
        case 'save': savePng(); break;
        case 'share': shareImage(); break;
    }
    pendingAction = null;
}

// =====================================
// 保存（PNGダウンロード）
// =====================================
function getResultCanvas() {
    if (!isCaptured || !internalResultCanvas) {
        return null;
    }
    // もしスライダー操作などで pending なら即時最終版を確定
    if (pendingFullRender) {
        try {
            internalResultCanvas = renderFrame({
                ...buildRenderOptions(),
                outputWidth: FULL_RENDER_W,
                outputHeight: FULL_RENDER_H,
            });
            pendingFullRender = false;
        } catch (e) {
            addDebugLog('save-sync-render-error', { message: e.message });
        }
    }
    return internalResultCanvas;
}

function savePng() {
    const canvas = getResultCanvas();
    if (!canvas) {
        showToast('保存する画像がありません');
        return;
    }
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}${String(now.getSeconds()).padStart(2,'0')}`;
    const filename = `PrintPhoto_${ts}.png`;
    downloadCanvas(canvas, filename);
    showToast('画像を保存しました');
}

function downloadCanvas(canvas, filename) {
    const link = document.createElement('a');
    link.download = filename;
    link.href = canvas.toDataURL('image/png');
    link.click();
}

// =====================================
// 共有
// =====================================
async function shareImage() {
    const canvas = getResultCanvas();
    if (!canvas) {
        showToast('共有する画像がありません');
        return;
    }
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) {
        showToast('画像の共有準備に失敗しました');
        return;
    }
    const file = new File([blob], 'PrintPhoto.png', { type: 'image/png' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
            await navigator.share({
                files: [file],
                title: inputTitle.value || 'PrintPhoto',
                text: getShareText(),
            });
            showToast('共有しました');
            return;
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.error('Share failed:', err);
        }
    }
    openXIntent();
}

function openXIntent() {
    const text = encodeURIComponent(getShareText());
    const url = `https://x.com/intent/post?text=${text}`;
    window.open(url, '_blank', 'noopener,noreferrer');
    showToast('Xの投稿画面を開きました');
}

function getShareText() {
    const parts = [];
    if (inputTitle.value) parts.push(inputTitle.value);
    const tags = ['#PrintPhoto'];
    try {
        const custom = localStorage.getItem('pp_custom_tags');
        if (custom) tags.push(...custom.split(/\s+/).filter(t => t.startsWith('#')));
    } catch (e) {}
    parts.push(tags.join(' '));
    parts.push(window.location.href);
    return parts.join('\n');
}

// =====================================
// 位置情報
// =====================================
async function handleGetLocation() {
    if (!isSecureDeviceContext()) {
        showToast('位置情報を使うにはHTTPS接続が必要です');
        return;
    }
    const suggestionsEl = document.getElementById('location-suggestions');
    suggestionsEl.innerHTML = '<div class="location-suggestion-item">読み込み中...</div>';
    suggestionsEl.classList.add('active');
    try {
        const pos = await getCurrentPosition();
        const results = await reverseGeocode(pos.lat, pos.lon);
        renderLocationSuggestions(results);
    } catch (err) {
        console.error('Location error:', err);
        if (err.code === 1) {
            showToast('位置情報の取得が許可されていません');
        } else {
            showToast('位置情報の取得に失敗しました');
        }
        suggestionsEl.classList.remove('active');
    }
}

function renderLocationSuggestions(results) {
    const el = document.getElementById('location-suggestions');
    if (!results || results.length === 0) {
        el.innerHTML = '<div class="location-suggestion-item">候補が見つかりませんでした</div>';
        el.classList.add('active');
        return;
    }
    el.innerHTML = results.map(r =>
        `<div class="location-suggestion-item" data-name="${escapeHtml(r.name)}">${escapeHtml(r.name)}</div>`
    ).join('');
    el.classList.add('active');
    el.querySelectorAll('.location-suggestion-item').forEach(item => {
        item.addEventListener('click', () => {
            inputLocation.value = item.dataset.name;
            saveFormState();
            syncFrameTextLayer();
            if (isCaptured) renderResultFromState();
            el.classList.remove('active');
        });
    });
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// =====================================
// サムネイル管理
// =====================================
async function restoreThumbnails() {
    try {
        const thumbs = await getAllThumbnails();
        renderThumbnails(thumbs);
    } catch (err) {
        console.warn('Failed to restore thumbnails:', err);
    }
}

function renderThumbnails(thumbs) {
    const activeControl = thumbnailGrid.contains(document.activeElement)
        ? document.activeElement.closest('.thumbnail-select, .thumbnail-delete')
        : null;
    const focusToRestore = activeControl
        ? { id: activeControl.dataset.id, className: activeControl.className }
        : null;

    if (!thumbs || thumbs.length === 0) {
        thumbnailGrid.innerHTML = '<p class="empty-text" data-testid="thumbnail-empty">まだ履歴がありません</p>';
        return;
    }
    thumbnailGrid.innerHTML = thumbs.map(t => `
        <div class="thumbnail-item" data-id="${t.id}">
            <button type="button" class="thumbnail-select" data-id="${t.id}" aria-label="履歴画像を使用">
                <img src="${t.dataUrl}" alt="" loading="lazy">
            </button>
            <button class="thumbnail-delete" data-id="${t.id}" aria-label="削除">×</button>
        </div>
    `).join('');

    thumbnailGrid.querySelectorAll('.thumbnail-delete').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            try {
                await deleteThumbnail(id);
                await restoreThumbnails();
            } catch (err) {
                console.error('Delete thumbnail failed:', err);
            }
        });
    });

    thumbnailGrid.querySelectorAll('.thumbnail-select').forEach(button => {
        button.addEventListener('click', async () => {
            const id = button.dataset.id;
            try {
                const dataUrl = await loadThumbnail(id);
                if (!dataUrl) {
                    showToast('履歴画像の読み込みに失敗しました');
                    return;
                }
                await applyImage(dataUrl, false);
                closeHistoryModal();
            } catch (err) {
                console.error('Load from history failed:', err);
                showToast('履歴からの読み込みに失敗しました');
            }
        });
    });

    if (focusToRestore) {
        const replacement = Array.from(thumbnailGrid.querySelectorAll(`.${focusToRestore.className}`))
            .find(element => element.dataset.id === focusToRestore.id);
        replacement?.focus();
    }
}

// =====================================
// トースト
// =====================================
function showToast(message) {
    let toast = document.querySelector('.toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.className = 'toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        toast.setAttribute('aria-atomic', 'true');
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 3000);
}

// =====================================
// スタート
// =====================================
document.addEventListener('DOMContentLoaded', init);

// グローバルに公開
window.PrintPhoto = {
    showToast,
    copyDebugLogs,
    debugLogs,
    addDebugLog,
    getState: () => ({
        shutterState,
        isCaptured,
        isImageReady,
        selectedImageDataUrl,
        getInternalResultCanvas: () => internalResultCanvas,
        getInternalResultThumbnailCanvas: () => internalResultThumbnailCanvas,
        getVideoSnapshot: () => videoSnapshot,
    }),
    // テスト用フック: カメラ起動フローを直接実行
    __testStartCamera: () => startCameraFromShutter(),
    // テスト用フック: 撮影フローを直接実行
    __testTakePicture: () => takePicture(),
};

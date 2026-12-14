/**
 * 縦横比を保ったまま、指定した最大辺に収まるサイズを返す。
 */
export function getContainedSize(width, height, maxDimension) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new TypeError('画像サイズが不正です');
    }
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
}

const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const MAX_IMAGE_FILE_BYTES = 25 * 1024 * 1024;

/**
 * ファイル選択のaccept属性を迂回した入力も含め、形式とサイズを検証する。
 */
export function validateImageFile(file) {
    if (!file || !SUPPORTED_IMAGE_TYPES.has(file.type)) {
        return { valid: false, message: 'PNG・JPEG・WebP画像を選択してください' };
    }
    if (file.size > MAX_IMAGE_FILE_BYTES) {
        return { valid: false, message: '画像サイズは25MB以下にしてください' };
    }
    return { valid: true, message: '' };
}

/**
 * 履歴用に透過を保持した縮小PNG Data URLを作成する。
 */
export function createHistoryImageDataUrl(sourceCanvas, maxDimension = 1024) {
    const { width, height } = getContainedSize(sourceCanvas.width, sourceCanvas.height, maxDimension);
    if (width === sourceCanvas.width && height === sourceCanvas.height) {
        return sourceCanvas.toDataURL('image/png');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(sourceCanvas, 0, 0, width, height);
    return canvas.toDataURL('image/png');
}

/**
 * 色温度スライダー値 (-100〜+100) から乗算する色 (RGB 0〜255) を返す。
 * +で暖色 (青と少し緑を弱める)、-で寒色 (赤と少し緑を弱める)。0 のときは null。
 */
export function getTemperatureTint(temperature) {
    const t = Math.max(-100, Math.min(100, Number(temperature) || 0));
    if (t === 0) return null;
    const k = Math.abs(t) / 100;
    const ch = (amount) => Math.round(255 * (1 - amount * k));
    // 寒色側は赤を下げすぎると緑より赤が弱くなり、肌が青緑っぽくなるので控えめにする
    return t > 0
        ? { r: 255, g: ch(0.12), b: ch(0.38) }
        : { r: ch(0.22), g: ch(0.14), b: 255 };
}

const temperatureTintCache = new WeakMap();

/** ctx の画素の RGB に tint/255 を掛ける。アルファはそのまま。読めなければ false */
function multiplyPixels(ctx, width, height, tint) {
    if (!width || !height) return true;
    let image;
    try {
        image = ctx.getImageData(0, 0, width, height);
    } catch (e) {
        return false;
    }
    const data = image.data;
    const kr = tint.r / 255, kg = tint.g / 255, kb = tint.b / 255;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        data[i] = Math.round(data[i] * kr);
        data[i + 1] = Math.round(data[i + 1] * kg);
        data[i + 2] = Math.round(data[i + 2] * kb);
    }
    ctx.putImageData(image, 0, 0);
    return true;
}

/**
 * 透過画像に色温度の色味を乗算した新しい canvas を返す (透過部分はそのまま)。
 * ctx.filter の hue-rotate は色相を回すだけで暖色/寒色にならないため、
 * 画素ごとに RGB へ色を掛ける (アルファは触らない)。canvas の multiply 合成だと
 * 半透明の縁に色が混ざって明るい縁取りが出るので使わない。
 * 画素を読めない場合 (別オリジン画像など) だけ合成方式に戻す。
 * 同じ画像・同じ値なら前回の結果を使い回す。temperature=0 なら source をそのまま返す。
 */
export function createTemperatureTintedCanvas(source, temperature) {
    const tint = getTemperatureTint(temperature);
    if (!tint || !source) return source;

    const cached = temperatureTintCache.get(source);
    if (cached && cached.temperature === temperature
        && cached.width === source.width && cached.height === source.height) {
        return cached.canvas;
    }

    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0);
    if (!multiplyPixels(ctx, canvas.width, canvas.height, tint)) {
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = `rgb(${tint.r}, ${tint.g}, ${tint.b})`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(source, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
    }

    temperatureTintCache.set(source, {
        temperature,
        width: source.width,
        height: source.height,
        canvas,
    });
    return canvas;
}

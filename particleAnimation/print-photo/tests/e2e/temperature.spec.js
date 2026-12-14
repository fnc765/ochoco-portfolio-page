/**
 * PrintPhoto - 色温度調整 E2Eテスト
 *
 * 色温度は hue-rotate ではなく、色を乗算した画像に差し替えて描く。
 * +で暖色 (青が減り赤はそのまま)、-で寒色 (赤が減り青はそのまま) になることを、
 * overlay-canvas と撮影後の内部キャンバスの画素で実機Chromiumで検証する。
 * 既定のテスト画像 (green-screen.png) はマゼンタ (255,0,255) と緑 (0,255,0) なので、
 * 赤と青の合計で向きを判定できる。
 */

import { test, expect, selectImage, startCamera, takePicture, captureFilterOnDraw, snapshotSlider } from './helpers.js';

/** canvas の不透明な画素の R/G/B 合計を返す */
function sumChannelsScript(canvas) {
    const ctx = canvas.getContext('2d');
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        r += data[i]; g += data[i + 1]; b += data[i + 2];
    }
    return { r, g, b };
}

async function overlaySumsAt(page, value) {
    return page.evaluate(async ([v, fnSrc]) => {
        const sum = new Function('return ' + fnSrc)();
        const t = document.getElementById('temperature-slider');
        t.value = String(v);
        t.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        return sum(document.getElementById('overlay-canvas'));
    }, [value, sumChannelsScript.toString()]);
}

async function resultSums(page) {
    return page.evaluate((fnSrc) => {
        const sum = new Function('return ' + fnSrc)();
        const canvas = window.PrintPhoto.getState().getInternalResultCanvas();
        return sum(canvas);
    }, sumChannelsScript.toString());
}

test.describe('色温度 (temperature) スライダー', () => {
    test('E-T1: スライダーが DOM に存在し初期値 0', async ({ page }) => {
        await selectImage(page);
        const slider = page.locator('#temperature-slider');
        await expect(slider).toBeAttached();
        const snap = await snapshotSlider(page, 'temperature-slider');
        expect(snap.value).toBe('0');
        expect(snap.min).toBe('-100');
        expect(snap.max).toBe('100');
    });

    test('E-T2: +100 で青が減り赤はそのまま、-100 で赤が減り青はそのまま (hue-rotate は使わない)', async ({ page }) => {
        await selectImage(page);
        await startCamera(page);

        const zero = await overlaySumsAt(page, 0);
        const plus = await overlaySumsAt(page, 100);
        const minus = await overlaySumsAt(page, -100);

        expect(zero.b).toBeGreaterThan(0);
        expect(plus.b).toBeLessThan(zero.b * 0.8);
        expect(Math.abs(plus.r - zero.r)).toBeLessThan(zero.r * 0.02);
        expect(minus.r).toBeLessThan(zero.r * 0.8);
        expect(Math.abs(minus.b - zero.b)).toBeLessThan(zero.b * 0.02);

        const filters = await captureFilterOnDraw(page, 'temperature-slider', 100);
        expect(filters.every(f => !String(f).includes('hue-rotate'))).toBe(true);
    });

    test('E-T3: 中間値 50 は 0 と +100 の間の色になる', async ({ page }) => {
        await selectImage(page);
        await startCamera(page);
        const zero = await overlaySumsAt(page, 0);
        const half = await overlaySumsAt(page, 50);
        const plus = await overlaySumsAt(page, 100);
        expect(half.b).toBeLessThan(zero.b);
        expect(half.b).toBeGreaterThan(plus.b);
    });

    test('E-T4: brightness/contrast と組み合わせても filter に hue-rotate が入らない', async ({ page }) => {
        await selectImage(page);
        await startCamera(page);
        const result = await page.evaluate(async () => {
            const b = document.getElementById('brightness-slider');
            const c = document.getElementById('contrast-slider');
            const t = document.getElementById('temperature-slider');
            b.value = '120';
            c.value = '90';
            t.value = '25';

            const overlay = document.getElementById('overlay-canvas');
            const ctx = overlay.getContext('2d');
            const observed = [];
            const origDI = ctx.drawImage.bind(ctx);
            ctx.drawImage = function (...args) {
                observed.push(this.filter);
                return origDI(...args);
            };
            t.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 0));
            ctx.drawImage = origDI;
            return observed;
        });
        const lastFilter = result[result.length - 1];
        expect(lastFilter).toContain('brightness(120%)');
        expect(lastFilter).toContain('contrast(90%)');
        expect(lastFilter).not.toContain('hue-rotate');
    });

    test('E-T5: 撮影後のスライダー操作で保存用の内部キャンバスも暖色になる', async ({ page }) => {
        await selectImage(page);
        await startCamera(page);
        await takePicture(page);
        const before = await resultSums(page);
        await page.evaluate(() => {
            const slider = document.getElementById('temperature-slider');
            slider.value = '100';
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await page.waitForTimeout(300);
        const after = await resultSums(page);
        expect(after.b).toBeLessThan(before.b);
        expect(Math.abs(after.r - before.r)).toBeLessThan(before.r * 0.02);
    });

    test('E-T6: 視覚的回帰チェック - 色温度 0 / +100 / -100 のスクリーンショット', async ({ page }) => {
        await selectImage(page);
        for (const [label, value] of [['0', '0'], ['plus100', '100'], ['minus100', '-100']]) {
            await page.evaluate((v) => {
                const t = document.getElementById('temperature-slider');
                t.value = v;
                t.dispatchEvent(new Event('input', { bubbles: true }));
            }, value);
            await page.waitForTimeout(300);
            await page.screenshot({ path: `tests/e2e/test-results/temperature-${label}.png`, fullPage: true });
        }
    });
});

import { describe, expect, it } from 'vitest';
import {
    createTemperatureTintedCanvas,
    getContainedSize,
    getTemperatureTint,
    validateImageFile,
} from '../../image-utils.js';

describe('history image sizing', () => {
    it('U-I1: 大きな画像を縦横比を保って上限内へ縮小する', () => {
        expect(getContainedSize(4000, 2000, 1024)).toEqual({ width: 1024, height: 512 });
        expect(getContainedSize(2000, 4000, 1024)).toEqual({ width: 512, height: 1024 });
    });

    it('U-I2: 上限内の画像は拡大しない', () => {
        expect(getContainedSize(640, 480, 1024)).toEqual({ width: 640, height: 480 });
    });

    it('U-I3: 対応画像形式だけを受け付ける', () => {
        expect(validateImageFile(new File(['png'], 'avatar.png', { type: 'image/png' })).valid).toBe(true);
        expect(validateImageFile(new File(['svg'], 'avatar.svg', { type: 'image/svg+xml' }))).toEqual({
            valid: false,
            message: 'PNG・JPEG・WebP画像を選択してください',
        });
    });

    it('U-I4: 25MBを超える画像を拒否する', () => {
        const oversized = { type: 'image/png', size: 25 * 1024 * 1024 + 1 };
        expect(validateImageFile(oversized)).toEqual({
            valid: false,
            message: '画像サイズは25MB以下にしてください',
        });
    });
});

describe('色温度の色味', () => {
    it('U-IT1: 0 のときは色を掛けない (null)', () => {
        expect(getTemperatureTint(0)).toBe(null);
        expect(getTemperatureTint('abc')).toBe(null);
    });

    it('U-IT2: + は暖色 (赤はそのまま、青を一番弱める)', () => {
        const tint = getTemperatureTint(100);
        expect(tint.r).toBe(255);
        expect(tint.b).toBeLessThan(tint.g);
        expect(tint.g).toBeLessThan(255);
    });

    it('U-IT3: - は寒色 (青はそのまま、赤を一番弱める)', () => {
        const tint = getTemperatureTint(-100);
        expect(tint.b).toBe(255);
        expect(tint.r).toBeLessThan(tint.g);
        expect(tint.g).toBeLessThan(255);
    });

    it('U-IT4: 範囲外の値は ±100 に丸める', () => {
        expect(getTemperatureTint(500)).toEqual(getTemperatureTint(100));
        expect(getTemperatureTint(-500)).toEqual(getTemperatureTint(-100));
    });

    it('U-IT5: 強さは値に比例して小さくなる (50 は 100 の半分ほど)', () => {
        const half = getTemperatureTint(50);
        const full = getTemperatureTint(100);
        expect(Math.abs((255 - half.b) - (255 - full.b) / 2)).toBeLessThanOrEqual(1);
    });

    it('U-IT6: createTemperatureTintedCanvas は 0 なら元の canvas、それ以外は同じ大きさの別 canvas', () => {
        const source = document.createElement('canvas');
        source.width = 30;
        source.height = 20;
        expect(createTemperatureTintedCanvas(source, 0)).toBe(source);
        const tinted = createTemperatureTintedCanvas(source, 60);
        expect(tinted).not.toBe(source);
        expect(tinted.width).toBe(30);
        expect(tinted.height).toBe(20);
    });

    it('U-IT7: 画素の RGB だけに色を掛け、半透明の黒は黒のまま・アルファも変えない', () => {
        const source = document.createElement('canvas');
        source.width = 2;
        source.height = 1;
        const sctx = source.getContext('2d');
        const img = sctx.getImageData(0, 0, 2, 1);
        img.data.set([255, 255, 255, 255, 0, 0, 0, 128]);
        sctx.putImageData(img, 0, 0);

        const tint = getTemperatureTint(100);
        const out = createTemperatureTintedCanvas(source, 100).getContext('2d').getImageData(0, 0, 2, 1).data;
        expect(Array.from(out.slice(0, 4))).toEqual([tint.r, tint.g, tint.b, 255]);
        expect(Array.from(out.slice(4, 8))).toEqual([0, 0, 0, 128]);
    });
});

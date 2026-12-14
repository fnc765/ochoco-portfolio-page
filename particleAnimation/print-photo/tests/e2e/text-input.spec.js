/**
 * PrintPhoto - テキスト入力フォーム E2Eテスト
 *
 * 1ページUIでは撮影前後で常時表示。タイトル・撮影者・日付・場所の入力が
 * プレビュー枠の frame-text-layer に即時反映され、localStorage へ保存される。
 */

import { test, expect, selectAndCapture, openApp } from './helpers.js';

test.describe('テキスト入力フォーム', () => {
    test('E-TX1: 撮影前でもフォームにタイトル・撮影者・日付・場所が入力できる', async ({ page }) => {
        await openApp(page);
        await page.locator('[data-testid="title-input"]').fill('テストタイトル');
        await page.locator('[data-testid="photographer-input"]').fill('おちょこ');
        await page.locator('#input-location').fill('東京');

        await expect(page.locator('[data-testid="title-input"]')).toHaveValue('テストタイトル');
        await expect(page.locator('[data-testid="photographer-input"]')).toHaveValue('おちょこ');
        await expect(page.locator('#input-location')).toHaveValue('東京');
    });

    test('E-TX2: 入力したテキストが frame-text-layer に反映される', async ({ page }) => {
        await selectAndCapture(page);
        await page.locator('[data-testid="title-input"]').fill('MyTitle');
        await page.locator('[data-testid="photographer-input"]').fill('Ochoco');
        await page.waitForTimeout(200);

        const title = await page.evaluate(() => document.getElementById('frame-title').textContent);
        const photographer = await page.evaluate(() =>
            document.querySelector('#frame-photographer .meta-text').textContent
        );
        expect(title).toBe('MyTitle');
        expect(photographer).toBe('Ochoco');
    });

    test('E-TX3: localStorage にフォーム状態が保存される', async ({ page }) => {
        await openApp(page);
        await page.locator('[data-testid="title-input"]').fill('SaveState');
        await page.waitForTimeout(200);

        const stored = await page.evaluate(() => localStorage.getItem('pp_state'));
        expect(stored).toBeTruthy();
        const parsed = JSON.parse(stored);
        expect(parsed.title).toBe('SaveState');
    });

    test('E-TX4: リロード後もタイトルと撮影者は残り、日付は今日・場所は空に戻る', async ({ page }) => {
        // 1回目: テキストを入力して localStorage に保存
        await openApp(page);
        await page.locator('[data-testid="title-input"]').fill('保存タイトル');
        await page.locator('[data-testid="photographer-input"]').fill('保存撮影者');
        await page.locator('#input-location').fill('保存場所');
        await page.locator('[data-testid="date-input"]').fill('2025-01-15');
        await page.waitForTimeout(200);

        // 日付と場所は撮影ごとの情報なので保存されない
        const stored = JSON.parse(await page.evaluate(() => localStorage.getItem('pp_state')));
        expect(stored.title).toBe('保存タイトル');
        expect(stored.photographer).toBe('保存撮影者');
        expect(stored).not.toHaveProperty('date');
        expect(stored).not.toHaveProperty('location');

        // 2回目: ページを再読み込み
        await page.reload();
        await expect(page.locator('[data-testid="main-view"]')).toBeVisible({ timeout: 10000 });

        const result = await page.evaluate(() => {
            const d = new Date();
            const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            return {
                today,
                title: document.getElementById('frame-title').textContent,
                photographer: document.querySelector('#frame-photographer .meta-text').textContent,
                dateValue: document.getElementById('input-date').value,
                locationValue: document.getElementById('input-location').value,
                locText: document.querySelector('#frame-date-location .meta-loc-text').textContent,
            };
        });

        expect(result.title).toBe('保存タイトル');
        expect(result.photographer).toBe('保存撮影者');
        expect(result.dateValue).toBe(result.today);
        expect(result.locationValue).toBe('');
        expect(result.locText).toBe('');
    });

    test('E-TX5: 以前の保存データに日付と場所があっても復元しない', async ({ page }) => {
        await openApp(page);
        await page.evaluate(() => {
            localStorage.setItem('pp_state', JSON.stringify({
                title: '旧タイトル', photographer: '旧撮影者', date: '2025-01-15', location: '旧場所',
            }));
        });
        await page.reload();
        await expect(page.locator('[data-testid="main-view"]')).toBeVisible({ timeout: 10000 });
        const result = await page.evaluate(() => ({
            title: document.getElementById('input-title').value,
            date: document.getElementById('input-date').value,
            location: document.getElementById('input-location').value,
        }));
        expect(result.title).toBe('旧タイトル');
        expect(result.date).not.toBe('2025-01-15');
        expect(result.location).toBe('');
    });
});

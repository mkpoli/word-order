/**
 * Regression test for issue #144: connector SVG paths must realign when web
 * fonts finish loading after initial mount (or after switching font families),
 * even when `<output>`'s outer border-box dimensions do not change.
 */
import { existsSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const LOCAL_FONT_CANDIDATES = [
	'/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
	'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
	'/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
	'/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
	'/System/Library/Fonts/Supplemental/Courier New.ttf',
	'/System/Library/Fonts/Supplemental/Arial.ttf'
];

function findLocalFont(): Buffer | null {
	for (const candidate of LOCAL_FONT_CANDIDATES) {
		if (existsSync(candidate)) {
			return readFileSync(candidate);
		}
	}
	return null;
}

interface AlignmentSnapshot {
	outputWidth: number;
	outputHeight: number;
	pathCount: number;
	maxDriftX: number;
	firstRowWordCenters: number[];
}

async function measureConnectorAlignment(page: Page): Promise<AlignmentSnapshot> {
	return page.evaluate(() => {
		const output = document.querySelector('output');
		if (!output) {
			return { outputWidth: 0, outputHeight: 0, pathCount: 0, maxDriftX: Infinity, firstRowWordCenters: [] };
		}

		const outputRect = output.getBoundingClientRect();
		const zoom = Number.parseFloat(getComputedStyle(output).zoom) || 1;

		const rows = Array.from(output.querySelectorAll('.sentence-body')).map((row) => {
			const rowRect = row.getBoundingClientRect();
			const words = Array.from(row.querySelectorAll('.word')).map((el) => {
				const rect = el.getBoundingClientRect();
				return {
					left: (rect.left - outputRect.left) / zoom,
					right: (rect.right - outputRect.left) / zoom,
					color: getComputedStyle(el).color
				};
			});

			const segmentCenters = new Map<string, number[]>();
			let i = 0;
			while (i < words.length) {
				const color = words[i].color;
				let left = words[i].left;
				let right = words[i].right;
				let j = i + 1;
				while (j < words.length && words[j].color === color) {
					left = Math.min(left, words[j].left);
					right = Math.max(right, words[j].right);
					j += 1;
				}
				const center = (left + right) / 2;
				const list = segmentCenters.get(color) ?? [];
				list.push(center);
				segmentCenters.set(color, list);
				i = j;
			}

			return {
				centerY: ((rowRect.top + rowRect.bottom) / 2 - outputRect.top) / zoom,
				wordCenters: words.map((w) => (w.left + w.right) / 2),
				segmentCenters
			};
		});

		const paths = Array.from(output.querySelectorAll(':scope > svg path'));
		let maxDriftX = 0;

		for (const path of paths) {
			const d = path.getAttribute('d') ?? '';
			const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number);
			if (!nums || nums.length < 4) continue;

			const x1 = nums[0];
			const y1 = nums[1];
			const x2 = nums[nums.length - 2];
			const y2 = nums[nums.length - 1];
			const stroke = getComputedStyle(path).stroke;

			for (const [x, y] of [
				[x1, y1],
				[x2, y2]
			] as const) {
				let bestRow = rows[0];
				let bestRowDist = Infinity;
				for (const row of rows) {
					const dist = Math.abs(row.centerY - y);
					if (dist < bestRowDist) {
						bestRowDist = dist;
						bestRow = row;
					}
				}
				const candidates = bestRow?.segmentCenters.get(stroke) ?? [];
				if (candidates.length === 0) {
					maxDriftX = Infinity;
					continue;
				}
				const drift = Math.min(...candidates.map((cx) => Math.abs(cx - x)));
				if (drift > maxDriftX) maxDriftX = drift;
			}
		}

		return {
			outputWidth: Math.round(outputRect.width * 100) / 100,
			outputHeight: Math.round(outputRect.height * 100) / 100,
			pathCount: paths.length,
			maxDriftX,
			firstRowWordCenters: rows[0]?.wordCenters ?? []
		};
	});
}

test('connector lines realign when web fonts load after initial mount without resizing output', async ({ page }) => {
	const localFont = findLocalFont();
	test.skip(!localFont, 'No local TTF font available for deterministic font-swap test');

	let releaseSans!: () => void;
	const sansGate = new Promise<void>((resolve) => {
		releaseSans = resolve;
	});

	let releaseSerif!: () => void;
	const serifGate = new Promise<void>((resolve) => {
		releaseSerif = resolve;
	});

	await page.route('https://fonts.googleapis.com/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'text/css',
			body: `
				@font-face {
					font-family: 'Noto Sans';
					font-style: normal;
					font-weight: 400;
					font-display: swap;
					size-adjust: 140%;
					ascent-override: 50%;
					descent-override: 10%;
					line-gap-override: 0%;
					src: url('https://fonts.gstatic.com/mock-noto-sans.ttf') format('truetype');
				}
				@font-face {
					font-family: 'Noto Serif';
					font-style: normal;
					font-weight: 400;
					font-display: swap;
					size-adjust: 180%;
					ascent-override: 40%;
					descent-override: 10%;
					line-gap-override: 0%;
					src: url('https://fonts.gstatic.com/mock-noto-serif.ttf') format('truetype');
				}
			`
		});
	});

	await page.route('https://fonts.gstatic.com/mock-noto-sans.ttf', async (route) => {
		await sansGate;
		await route.fulfill({ status: 200, contentType: 'font/ttf', body: localFont! });
	});

	await page.route('https://fonts.gstatic.com/mock-noto-serif.ttf', async (route) => {
		await serifGate;
		await route.fulfill({ status: 200, contentType: 'font/ttf', body: localFont! });
	});

	// Seed a two-sentence document where the English row is narrower than the
	// Japanese row and tags use CJK characters, so swapping the Latin web font
	// shifts English word positions without changing <output>'s outer box size.
	await page.addInitScript(() => {
		localStorage.setItem(
			'word-order:state',
			JSON.stringify({
				schemaVersion: 1,
				sentences: [
					{
						lang: 'en',
						displayName: '英語',
						tokens: ['I', ' ', 'eat', ' ', 'glass'].map((text) => ({
							text,
							annotationsAbove: [],
							annotationsBelow: []
						})),
						showGloss: false,
						lanesAbove: 0,
						lanesBelow: 0
					},
					{
						lang: 'ja',
						displayName: '日本語',
						tokens: ['私', 'は', 'ガラス', 'を', '食べ', 'られます', '。', 'それ', 'は', '私', 'を', '傷つけ', 'ません', '。'].map((text) => ({
							text,
							annotationsAbove: [],
							annotationsBelow: []
						})),
						showGloss: false,
						lanesAbove: 0,
						lanesBelow: 0
					}
				],
				equivalency: [
					[[0], [0]],
					[[2], [4]],
					[[4], [2]]
				]
			})
		);
	});

	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto('/', { waitUntil: 'domcontentloaded' });

	const paths = page.locator('output > svg path');
	await expect(paths.first()).toBeVisible();
	await expect.poll(async () => (await measureConnectorAlignment(page)).maxDriftX, { timeout: 5000 }).toBeLessThanOrEqual(1.5);

	const beforeSans = await measureConnectorAlignment(page);
	expect(beforeSans.pathCount).toBe(3);

	// Release the initial web font after mount + initial drawLines have settled.
	releaseSans();
	await page.evaluate(() => document.fonts.ready);

	await expect
		.poll(
			async () => {
				const snap = await measureConnectorAlignment(page);
				return snap.pathCount > 0 ? snap.maxDriftX : Infinity;
			},
			{ timeout: 5000 }
		)
		.toBeLessThanOrEqual(1.5);

	const afterSans = await measureConnectorAlignment(page);
	// Confirm the font swap actually moved word positions while output dimensions stayed constant.
	const maxWordShiftSans = Math.max(...afterSans.firstRowWordCenters.map((cx, idx) => Math.abs(cx - beforeSans.firstRowWordCenters[idx])));
	expect(maxWordShiftSans).toBeGreaterThan(3);
	expect(afterSans.outputWidth).toBe(beforeSans.outputWidth);
	expect(afterSans.outputHeight).toBe(beforeSans.outputHeight);
	expect(afterSans.maxDriftX).toBeLessThanOrEqual(1.5);

	// Also verify switching font family triggers an on-demand font load (`loadingdone`)
	// that realigns connectors once the new face finishes downloading.
	await page.locator('select#font').selectOption('serif');
	await expect.poll(async () => (await measureConnectorAlignment(page)).maxDriftX, { timeout: 5000 }).toBeLessThanOrEqual(1.5);
	const beforeSerif = await measureConnectorAlignment(page);

	releaseSerif();
	await page.evaluate(() => document.fonts.ready);

	await expect
		.poll(
			async () => {
				const snap = await measureConnectorAlignment(page);
				return snap.pathCount > 0 ? snap.maxDriftX : Infinity;
			},
			{ timeout: 5000 }
		)
		.toBeLessThanOrEqual(1.5);

	const afterSerif = await measureConnectorAlignment(page);
	const maxWordShiftSerif = Math.max(...afterSerif.firstRowWordCenters.map((cx, idx) => Math.abs(cx - beforeSerif.firstRowWordCenters[idx])));
	expect(maxWordShiftSerif).toBeGreaterThan(3);
	expect(afterSerif.outputWidth).toBe(beforeSerif.outputWidth);
	expect(afterSerif.outputHeight).toBe(beforeSerif.outputHeight);
	expect(afterSerif.maxDriftX).toBeLessThanOrEqual(1.5);
});

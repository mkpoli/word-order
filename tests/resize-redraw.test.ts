/**
 * Regression test for issue #145: connector SVG paths must stay aligned with
 * their connected words after sudden viewport resizes across the full-width,
 * padding-shrink, and CSS-zoom bands.
 */
import { expect, test, type Page } from '@playwright/test';

interface AlignmentSnapshot {
	zoom: number;
	paddingLeft: number;
	pathCount: number;
	maxDriftX: number;
}

async function measureConnectorAlignment(page: Page): Promise<AlignmentSnapshot> {
	return page.evaluate(() => {
		const output = document.querySelector('output');
		if (!output) {
			return { zoom: 1, paddingLeft: 0, pathCount: 0, maxDriftX: Infinity };
		}

		const outputRect = output.getBoundingClientRect();
		const outputStyle = getComputedStyle(output);
		const zoom = Number.parseFloat(outputStyle.zoom) || 1;
		const paddingLeft = Number.parseFloat(outputStyle.paddingLeft) || 0;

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

			// Build centers for every contiguous same-color word span in the row.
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
				// Pick the row nearest to this endpoint vertically.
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
			zoom,
			paddingLeft,
			pathCount: paths.length,
			maxDriftX
		};
	});
}

test('connector lines stay aligned across padding-shrink and zoom resizes', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto('/');

	const paths = page.locator('output > svg path');
	await expect(paths.first()).toBeVisible();

	await expect.poll(async () => (await measureConnectorAlignment(page)).maxDriftX, { timeout: 5000 }).toBeLessThanOrEqual(1.5);

	const initial = await measureConnectorAlignment(page);
	expect(initial.pathCount).toBeGreaterThan(0);

	// Step through widths that exercise normal layout, horizontal padding-shrink
	// (zoom === 1 with reduced paddingLeft), and CSS zoom (< 1), plus sudden jumps back.
	const widths = [740, 710, 680, 500, 420, 1280, 710, 500, 1280];
	let sawPaddingShrink = false;
	let sawZoom = false;

	for (const width of widths) {
		await page.setViewportSize({ width, height: 900 });
		await expect
			.poll(
				async () => {
					const snap = await measureConnectorAlignment(page);
					return snap.pathCount > 0 ? snap.maxDriftX : Infinity;
				},
				{ timeout: 5000 }
			)
			.toBeLessThanOrEqual(1.5);

		const snap = await measureConnectorAlignment(page);
		if (snap.zoom === 1 && snap.paddingLeft < initial.paddingLeft) {
			sawPaddingShrink = true;
		}
		if (snap.zoom < 1) {
			sawZoom = true;
		}
	}

	expect(sawPaddingShrink).toBe(true);
	expect(sawZoom).toBe(true);
});

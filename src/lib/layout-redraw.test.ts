import { describe, expect, test } from 'bun:test';
import { computeFit, createLayoutRedrawScheduler, observeFontLoadRedraw } from './layout-redraw';

describe('computeFit', () => {
	test('keeps 1:1 scale and configured margins when diagram fits', () => {
		expect(computeFit({ containerWidth: 900, naturalWidth: 700, marginLeft: 32, marginRight: 32 })).toEqual({
			zoom: 1,
			padX: null
		});
	});

	test('shrinks horizontal padding before zooming when content fits without full margins', () => {
		expect(computeFit({ containerWidth: 660, naturalWidth: 704, marginLeft: 32, marginRight: 32 })).toEqual({
			zoom: 1,
			padX: 10
		});
	});

	test('zeroes horizontal padding and zooms down when content exceeds container', () => {
		expect(computeFit({ containerWidth: 320, naturalWidth: 704, marginLeft: 32, marginRight: 32 })).toEqual({
			zoom: 0.5,
			padX: 0
		});
	});

	test('returns default fit when disabled or container width is non-positive', () => {
		expect(computeFit({ containerWidth: 320, naturalWidth: 704, marginLeft: 32, marginRight: 32, disabled: true })).toEqual({
			zoom: 1,
			padX: null
		});
		expect(computeFit({ containerWidth: 0, naturalWidth: 704, marginLeft: 32, marginRight: 32 })).toEqual({
			zoom: 1,
			padX: null
		});
	});
});

describe('createLayoutRedrawScheduler', () => {
	function makeFrameHarness() {
		let nextId = 1;
		const queue = new Map<number, () => void>();
		return {
			scheduleFrame(cb: () => void) {
				const id = nextId++;
				queue.set(id, cb);
				return id;
			},
			cancelFrame(id: number) {
				queue.delete(id);
			},
			flushNextFrame() {
				const first = queue.entries().next();
				if (first.done) return false;
				const [id, cb] = first.value;
				queue.delete(id);
				cb();
				return true;
			},
			pendingCount() {
				return queue.size;
			}
		};
	}

	test('runs recomputeFit before flushDom and drawLines after flushDom', async () => {
		const events: string[] = [];
		const harness = makeFrameHarness();
		let resolveFlush!: () => void;

		const scheduler = createLayoutRedrawScheduler({
			recomputeFit: () => events.push('fit'),
			flushDom: () =>
				new Promise<void>((resolve) => {
					events.push('flush-start');
					resolveFlush = () => {
						events.push('flush-end');
						resolve();
					};
				}),
			drawLines: () => events.push('draw'),
			scheduleFrame: harness.scheduleFrame,
			cancelFrame: harness.cancelFrame
		});

		scheduler.schedule();
		expect(events).toEqual([]);

		harness.flushNextFrame();
		expect(events).toEqual(['fit', 'flush-start']);

		resolveFlush();
		await Promise.resolve();
		expect(events).toEqual(['fit', 'flush-start', 'flush-end', 'draw']);
	});

	test('coalesces burst resize events into a single animation frame', async () => {
		let fitCalls = 0;
		let drawCalls = 0;
		const harness = makeFrameHarness();

		const scheduler = createLayoutRedrawScheduler({
			recomputeFit: () => {
				fitCalls += 1;
			},
			flushDom: () => Promise.resolve(),
			drawLines: () => {
				drawCalls += 1;
			},
			scheduleFrame: harness.scheduleFrame,
			cancelFrame: harness.cancelFrame
		});

		scheduler.schedule();
		scheduler.schedule();
		scheduler.schedule();
		expect(harness.pendingCount()).toBe(1);

		harness.flushNextFrame();
		await Promise.resolve();
		expect(fitCalls).toBe(1);
		expect(drawCalls).toBe(1);
	});

	test('skips stale drawLines when a newer resize arrives mid-flush', async () => {
		const draws: number[] = [];
		let fitStep = 0;
		const resolvers: Array<() => void> = [];
		const harness = makeFrameHarness();

		const scheduler = createLayoutRedrawScheduler({
			recomputeFit: () => {
				fitStep += 1;
			},
			flushDom: () =>
				new Promise<void>((resolve) => {
					resolvers.push(resolve);
				}),
			drawLines: () => {
				draws.push(fitStep);
			},
			scheduleFrame: harness.scheduleFrame,
			cancelFrame: harness.cancelFrame
		});

		// First sudden resize starts flushing DOM.
		scheduler.schedule();
		harness.flushNextFrame();
		expect(fitStep).toBe(1);

		// Second resize arrives before first flush completes.
		scheduler.schedule();
		resolvers[0]();
		await Promise.resolve();
		expect(draws).toEqual([]);

		// Second frame completes and draws once with the latest layout.
		harness.flushNextFrame();
		expect(fitStep).toBe(2);
		resolvers[1]();
		await Promise.resolve();
		expect(draws).toEqual([2]);
	});

	test('cancel aborts both queued frames and in-flight flushes', async () => {
		let drawCalls = 0;
		let resolveFlush!: () => void;
		const harness = makeFrameHarness();

		const scheduler = createLayoutRedrawScheduler({
			recomputeFit: () => {},
			flushDom: () =>
				new Promise<void>((resolve) => {
					resolveFlush = resolve;
				}),
			drawLines: () => {
				drawCalls += 1;
			},
			scheduleFrame: harness.scheduleFrame,
			cancelFrame: harness.cancelFrame
		});

		scheduler.schedule();
		scheduler.cancel();
		expect(harness.pendingCount()).toBe(0);

		scheduler.schedule();
		harness.flushNextFrame();
		scheduler.cancel();
		resolveFlush();
		await Promise.resolve();
		expect(drawCalls).toBe(0);
	});
});

describe('observeFontLoadRedraw', () => {
	test('schedules redraw when fonts.ready resolves and on loadingdone events', async () => {
		let resolveReady!: () => void;
		const listeners = new Set<() => void>();
		const fakeFonts = {
			ready: new Promise<void>((resolve) => {
				resolveReady = resolve;
			}),
			addEventListener(_type: 'loadingdone', listener: () => void) {
				listeners.add(listener);
			},
			removeEventListener(_type: 'loadingdone', listener: () => void) {
				listeners.delete(listener);
			}
		};

		let calls = 0;
		const stop = observeFontLoadRedraw(fakeFonts, () => {
			calls += 1;
		});

		expect(calls).toBe(0);
		resolveReady();
		await Promise.resolve();
		expect(calls).toBe(1);

		for (const listener of listeners) listener();
		expect(calls).toBe(2);

		stop();
		expect(listeners.size).toBe(0);
		for (const listener of listeners) listener();
		expect(calls).toBe(2);
	});

	test('ignores fonts.ready resolution after dispose', async () => {
		let resolveReady!: () => void;
		const fakeFonts = {
			ready: new Promise<void>((resolve) => {
				resolveReady = resolve;
			})
		};

		let calls = 0;
		const stop = observeFontLoadRedraw(fakeFonts, () => {
			calls += 1;
		});
		stop();

		resolveReady();
		await Promise.resolve();
		expect(calls).toBe(0);
	});

	test('handles missing document.fonts gracefully', () => {
		let calls = 0;
		const stop = observeFontLoadRedraw(undefined, () => {
			calls += 1;
		});
		stop();
		expect(calls).toBe(0);
	});
});

/**
 * Fit-to-width calculation and coalesced layout-redraw scheduling for `<Output>`.
 *
 * When the viewport or container resizes abruptly (for example, opening or
 * closing browser DevTools), `window.resize` can fire before `ResizeObserver`
 * updates `fitPadX` / `fitZoom`, and `ResizeObserver` callbacks fire before
 * Svelte flushes the updated inline `padding` and `zoom` styles to the DOM.
 *
 * Centralising the sequence into one frame-coalesced pipeline guarantees:
 *   1. `recomputeFit()` measures the latest container/content geometry,
 *   2. `flushDom()` (Svelte `tick()`) applies any updated `padding` / `zoom`,
 *   3. `drawLines()` measures the settled DOM and redraws connector paths.
 */

export interface FitInput {
	containerWidth: number;
	naturalWidth: number;
	marginLeft: number;
	marginRight: number;
	disabled?: boolean;
}

export interface FitResult {
	zoom: number;
	padX: number | null;
}

export function computeFit({ containerWidth, naturalWidth, marginLeft, marginRight, disabled = false }: FitInput): FitResult {
	if (disabled || containerWidth <= 0) {
		return { zoom: 1, padX: null };
	}
	if (naturalWidth <= containerWidth) {
		return { zoom: 1, padX: null };
	}
	const noPad = Math.max(0, naturalWidth - marginLeft - marginRight);
	if (noPad <= containerWidth) {
		return {
			zoom: 1,
			padX: Math.max(0, Math.floor((containerWidth - noPad) / 2))
		};
	}
	return {
		zoom: containerWidth / noPad,
		padX: 0
	};
}

export interface LayoutRedrawSchedulerOptions {
	recomputeFit: () => void;
	flushDom: () => Promise<void>;
	drawLines: () => void;
	scheduleFrame?: (callback: () => void) => number;
	cancelFrame?: (id: number) => void;
}

export interface LayoutRedrawScheduler {
	/** Queue a fit + DOM-flush + redraw pass for the next animation frame. */
	schedule(): void;
	/** Cancel any pending frame and ignore in-flight flushes. */
	cancel(): void;
}

export function createLayoutRedrawScheduler({
	recomputeFit,
	flushDom,
	drawLines,
	scheduleFrame = (cb) => requestAnimationFrame(cb),
	cancelFrame = (id) => cancelAnimationFrame(id)
}: LayoutRedrawSchedulerOptions): LayoutRedrawScheduler {
	let frameId: number | null = null;
	let generation = 0;

	return {
		schedule() {
			generation += 1;
			if (frameId !== null) return;
			frameId = scheduleFrame(() => {
				frameId = null;
				const runGeneration = generation;
				recomputeFit();
				void flushDom().then(() => {
					if (runGeneration !== generation) return;
					drawLines();
				});
			});
		},
		cancel() {
			generation += 1;
			if (frameId !== null) {
				cancelFrame(frameId);
				frameId = null;
			}
		}
	};
}

export interface FontFaceSetLike {
	readonly ready?: Promise<unknown>;
	addEventListener?: (type: 'loadingdone', listener: () => void) => void;
	removeEventListener?: (type: 'loadingdone', listener: () => void) => void;
}

/**
 * Trigger a layout redraw when web fonts finish loading.
 *
 * `<output>` renders with `display=swap` Google Fonts, so initial mount can
 * measure fallback system-font metrics before the web fonts arrive. When a
 * loaded font swaps into a non-widest row (or a later unicode-range subset
 * loads after a font-family/style change), word bounding boxes can shift
 * without changing `<output>`'s outer border-box size, so `ResizeObserver`
 * never fires. Subscribing to both `fonts.ready` and `loadingdone` catches
 * initial load as well as subsequent on-demand font faces.
 */
export function observeFontLoadRedraw(fonts: FontFaceSetLike | null | undefined, onRedraw: () => void): () => void {
	if (!fonts) return () => {};

	let disposed = false;
	const trigger = () => {
		if (!disposed) onRedraw();
	};

	void fonts.ready?.then(trigger, () => {});
	fonts.addEventListener?.('loadingdone', trigger);

	return () => {
		disposed = true;
		fonts.removeEventListener?.('loadingdone', trigger);
	};
}

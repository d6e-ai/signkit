import { expect, test } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { emittedImageStreamBytes } from '$lib/adapters/pdf/pdf-composer';
import { decodePng } from '$lib/adapters/pdf/png-image';
import {
	MAX_SIGNATURE_ASSET_BYTES,
	MAX_SIGNATURE_EMITTED_IMAGE_BYTES,
	SIGNATURE_ASSET_REF_PREFIX
} from '$lib/application/documents/signature-asset';
import SignatureCanvasTestHost from './signature-canvas-test-host.svelte';

const assetRef = `${SIGNATURE_ASSET_REF_PREFIX}${'a'.repeat(64)}`;
const secondAssetRef = `${SIGNATURE_ASSET_REF_PREFIX}${'b'.repeat(64)}`;

interface FetchRecorder {
	calls: number;
	bodies: Uint8Array[];
	restore(): void;
}

/** Replaces `window.fetch` and counts every call the component makes. */
function recordFetch(respond: (call: number) => Promise<Response>): FetchRecorder {
	const original = window.fetch;
	const recorder: FetchRecorder = {
		calls: 0,
		bodies: [],
		restore: (): void => {
			window.fetch = original;
		}
	};
	window.fetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		recorder.calls += 1;
		if (init?.body instanceof Uint8Array) {
			recorder.bodies.push(new Uint8Array(init.body));
		}
		return respond(recorder.calls);
	}) as typeof fetch;
	return recorder;
}

function jsonResponse(ref: string): Response {
	return new Response(JSON.stringify({ assetRef: ref }), {
		status: 201,
		headers: { 'content-type': 'application/json' }
	});
}

function draw(canvas: HTMLCanvasElement, offset: number = 0): void {
	canvas.dispatchEvent(
		new PointerEvent('pointerdown', {
			bubbles: true,
			clientX: 10 + offset,
			clientY: 10,
			pointerId: 1
		})
	);
	canvas.dispatchEvent(
		new PointerEvent('pointermove', {
			bubbles: true,
			clientX: 40 + offset,
			clientY: 30,
			pointerId: 1
		})
	);
	canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
}

test('keeps the field empty until the dialog is confirmed, including a prefilled typed name', async () => {
	const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });

	await expect.element(screen.getByRole('button', { name: 'Add signature' })).toBeVisible();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');

	await screen.getByRole('button', { name: 'Add signature' }).click();
	const dialog = screen.getByRole('dialog', { name: 'Add your signature' });
	await expect.element(dialog).toBeVisible();
	await expect.element(screen.getByRole('button', { name: 'Close' })).toBeVisible();
	await expect
		.element(screen.getByRole('tab', { name: 'Type' }))
		.toHaveAttribute('aria-selected', 'true');
	const typed = screen.getByLabelText('Typed signature');
	await expect.element(typed).toHaveValue('Alex Rivera');
	await expect.element(typed).toHaveFocus();
	await typed.fill('   ');
	await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();

	await screen.getByRole('button', { name: 'Cancel' }).click();
	await expect.element(screen.getByRole('button', { name: 'Add signature' })).toBeVisible();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');

	await screen.getByRole('button', { name: 'Add signature' }).click();
	await screen.getByRole('button', { name: 'Use this signature' }).click();
	await expect.element(screen.getByRole('button', { name: 'Alex Rivera' })).toBeVisible();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('Alex Rivera');
});

test('lets the signer confirm or edit the signature name suggested by the sender', async () => {
	const screen = await render(SignatureCanvasTestHost, {
		recipientName: 'Legal Department',
		signatureDisplayName: 'Alex Rivera'
	});

	await screen.getByRole('button', { name: 'Add signature' }).click();
	const typed = screen.getByLabelText('Typed signature');
	await expect.element(typed).toHaveValue('Alex Rivera');
	await expect.element(screen.getByText(/The sender suggested this signature name/)).toBeVisible();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');

	await typed.fill('Alex M. Rivera');
	await screen.getByRole('button', { name: 'Use this signature' }).click();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('Alex M. Rivera');
});

test('reopening a confirmed typed signature shows that value, not a discarded edit', async () => {
	const screen = await render(SignatureCanvasTestHost, {
		recipientName: 'Alex Rivera',
		initialValue: 'Jordan Lee'
	});

	await screen.getByRole('button', { name: 'Jordan Lee' }).click();
	const typed = screen.getByLabelText('Typed signature');
	await expect.element(typed).toHaveFocus();
	await expect.element(typed).toHaveValue('Jordan Lee');
	await typed.fill('Discarded draft');
	await screen.getByRole('button', { name: 'Cancel' }).click();
	expect(screen.getByTestId('committed-signature').element().textContent).toBe('Jordan Lee');

	await screen.getByRole('button', { name: 'Jordan Lee' }).click();
	await expect.element(screen.getByLabelText('Typed signature')).toHaveValue('Jordan Lee');
});

test('drawing uploads nothing, and confirming uploads exactly once', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Draw' }).click();
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();

		const canvas = screen.getByLabelText('Signature', { exact: true });
		const node = canvas.element() as HTMLCanvasElement;
		draw(node);
		// Pointer events only touch the local canvas. Nothing leaves the browser
		// until the signer says this is their signature.
		draw(node, 20);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(recorder.calls).toBe(0);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled();

		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect.element(screen.getByRole('button', { name: 'Drawn signature' })).toBeVisible();
		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);
	} finally {
		recorder.restore();
	}
});

test('a failed upload keeps the dialog open and commits nothing', async () => {
	const recorder = recordFetch(async () => new Response('nope', { status: 500 }));
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Draw' }).click();
		const canvas = screen.getByLabelText('Signature', { exact: true });
		draw(canvas.element() as HTMLCanvasElement);
		expect(recorder.calls).toBe(0);

		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect
			.element(screen.getByRole('alert'))
			.toHaveTextContent('Could not save your drawn signature');
		// Still open, still one attempt, still nothing committed.
		await expect.element(screen.getByRole('dialog', { name: 'Add your signature' })).toBeVisible();
		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');
	} finally {
		recorder.restore();
	}
});

test('confirming an unchanged previously drawn signature reuses the asset without uploading', async () => {
	const recorder = recordFetch(async () => jsonResponse(secondAssetRef));
	try {
		const screen = await render(SignatureCanvasTestHost, {
			recipientName: 'Alex Rivera',
			initialValue: assetRef
		});

		await screen.getByRole('button', { name: 'Drawn signature' }).click();
		await expect
			.element(screen.getByRole('tab', { name: 'Draw' }))
			.toHaveAttribute('aria-selected', 'true');
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled();
		await screen.getByRole('button', { name: 'Use this signature' }).click();

		expect(recorder.calls).toBe(0);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);
	} finally {
		recorder.restore();
	}
});

test('a redraw never reuses the previously committed asset, and a failed redraw commits nothing', async () => {
	const recorder = recordFetch(async () => new Response('nope', { status: 500 }));
	try {
		const screen = await render(SignatureCanvasTestHost, {
			recipientName: 'Alex Rivera',
			initialValue: assetRef
		});

		await screen.getByRole('button', { name: 'Drawn signature' }).click();
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled();

		const canvas = screen.getByLabelText('Signature', { exact: true });
		draw(canvas.element() as HTMLCanvasElement);
		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect
			.element(screen.getByRole('alert'))
			.toHaveTextContent('Could not save your drawn signature');
		expect(recorder.calls).toBe(1);
		// The old asset is still the committed value, but the dialog will not
		// silently re-confirm it now that the canvas shows something else.
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);

		await screen.getByRole('button', { name: 'Cancel' }).click();
		await expect.element(screen.getByRole('button', { name: 'Drawn signature' })).toBeVisible();
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);
	} finally {
		recorder.restore();
	}
});

test('clearing during an upload discards the stale response', async () => {
	let finish: ((response: Response) => void) | undefined;
	const recorder = recordFetch(
		() =>
			new Promise<Response>((resolve) => {
				finish = resolve;
			})
	);
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Draw' }).click();
		const canvas = screen.getByLabelText('Signature', { exact: true });
		draw(canvas.element() as HTMLCanvasElement);
		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect.element(screen.getByRole('button', { name: 'Saving signature…' })).toBeVisible();

		await screen.getByRole('button', { name: 'Clear' }).click();
		finish?.(jsonResponse(assetRef));
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');
		await expect.element(screen.getByRole('dialog', { name: 'Add your signature' })).toBeVisible();
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();
	} finally {
		recorder.restore();
	}
});

test('cancelling during an upload never commits the late response', async () => {
	let finish: ((response: Response) => void) | undefined;
	const recorder = recordFetch(
		() =>
			new Promise<Response>((resolve) => {
				finish = resolve;
			})
	);
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Draw' }).click();
		const canvas = screen.getByLabelText('Signature', { exact: true });
		draw(canvas.element() as HTMLCanvasElement);
		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect.element(screen.getByRole('button', { name: 'Saving signature…' })).toBeVisible();

		await screen.getByRole('button', { name: 'Cancel' }).click();
		finish?.(jsonResponse(assetRef));
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe('(empty)');
		await expect.element(screen.getByRole('button', { name: 'Add signature' })).toBeVisible();
	} finally {
		recorder.restore();
	}
});

test('switching modes after drawing abandons the drawing rather than uploading it', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Draw' }).click();
		const canvas = screen.getByLabelText('Signature', { exact: true });
		draw(canvas.element() as HTMLCanvasElement);

		await screen.getByRole('tab', { name: 'Type' }).click();
		await screen.getByLabelText('Typed signature').fill('Alex Rivera');
		await screen.getByRole('button', { name: 'Use this signature' }).click();

		expect(recorder.calls).toBe(0);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe('Alex Rivera');
	} finally {
		recorder.restore();
	}
});

async function makeSealPngFile(options: {
	size: number;
	whiteBackground: boolean;
	name?: string;
}): Promise<File> {
	const canvas: HTMLCanvasElement = document.createElement('canvas');
	canvas.width = options.size;
	canvas.height = options.size;
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('2d context unavailable');
	if (options.whiteBackground) {
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(0, 0, options.size, options.size);
	}
	ctx.fillStyle = '#c82820';
	ctx.fillRect(
		Math.round(options.size * 0.25),
		Math.round(options.size * 0.25),
		Math.round(options.size * 0.5),
		Math.round(options.size * 0.5)
	);
	const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
	if (!blob) throw new Error('could not create png fixture');
	return new File([blob], options.name ?? 'seal.png', { type: 'image/png' });
}

test('generates a vermilion circular hanko from the signer surname and uploads PNG only on confirm', async () => {
	const recorder = recordFetch(async (call) =>
		jsonResponse(call === 1 ? assetRef : secondAssetRef)
	);
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: '柳澤 賢仁' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Stamp' }).click();

		const input = screen.getByLabelText('Name on seal');
		await expect.element(input).toHaveValue('柳澤');
		expect(recorder.calls).toBe(0);

		const preview = screen.getByLabelText('Stamp preview').element() as HTMLCanvasElement;
		expect(preview.width).toBe(256);
		expect(preview.height).toBe(256);

		// Wait one frame for the effect to paint the vermilion seal over a transparent background.
		await expect
			.poll(() => {
				const ctx = preview.getContext('2d');
				if (!ctx) return { cornerAlpha: -1, redPixels: 0 };
				const data = ctx.getImageData(0, 0, preview.width, preview.height).data;
				let redPixels = 0;
				for (let offset = 0; offset < data.length; offset += 4) {
					if (data[offset + 3] > 200 && data[offset] > 160 && data[offset + 1] < 80) {
						redPixels += 1;
					}
				}
				return { cornerAlpha: data[3], redPixels };
			})
			.toEqual({ cornerAlpha: 0, redPixels: expect.any(Number) });

		const ctx = preview.getContext('2d')!;
		const pixels = ctx.getImageData(0, 0, preview.width, preview.height).data;
		let redPixels = 0;
		for (let offset = 0; offset < pixels.length; offset += 4) {
			if (pixels[offset + 3] > 200 && pixels[offset] > 160 && pixels[offset + 1] < 80) {
				redPixels += 1;
			}
		}
		expect(redPixels).toBeGreaterThan(500);
		// The ring alone is thousands of pixels, so look inside it for the name.
		const inside = ctx.getImageData(64, 64, 128, 128).data;
		let inkInside = 0;
		for (let offset = 3; offset < inside.length; offset += 4) {
			if (inside[offset] > 200) inkInside += 1;
		}
		expect(inkInside).toBeGreaterThan(500);

		// Clearing the seal text disables confirmation.
		await input.fill('   ');
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();

		await input.fill('柳澤');
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled();
		await screen.getByRole('button', { name: 'Use this signature' }).click();

		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();
		expect(recorder.calls).toBe(1);
		expect(recorder.bodies).toHaveLength(1);
		// PNG magic header + bounded under 64 KiB
		expect([...recorder.bodies[0].slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(recorder.bodies[0].byteLength).toBeLessThanOrEqual(64 * 1024);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);

		// Reopening and confirming unchanged stamp reuses the asset without a second upload.
		await screen.getByRole('button', { name: 'Stamp applied' }).click();
		await expect
			.element(screen.getByRole('tab', { name: 'Stamp' }))
			.toHaveAttribute('aria-selected', 'true');
		await expect.element(screen.getByLabelText('Name on seal')).toHaveValue('柳澤');
		await screen.getByRole('button', { name: 'Use this signature' }).click();
		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);

		// Editing the seal text discards the cached asset and uploads fresh bytes.
		await screen.getByRole('button', { name: 'Stamp applied' }).click();
		await screen.getByLabelText('Name on seal').fill('佐藤');
		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect.element(screen.getByRole('dialog')).not.toBeInTheDocument();
		expect(recorder.calls).toBe(2);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(secondAssetRef);
	} finally {
		recorder.restore();
	}
});

test('uploads a custom seal image with automatic white-background transparency and validates bad types', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
		await screen.getByRole('button', { name: 'Add signature' }).click();
		await screen.getByRole('tab', { name: 'Stamp' }).click();
		await screen.getByRole('button', { name: 'Upload image' }).click();
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();

		const fileInput = screen.getByLabelText('Select seal image').element() as HTMLInputElement;

		// Reject unsupported SVG type before any upload happens.
		const badTransfer = new DataTransfer();
		badTransfer.items.add(new File(['<svg/>'], 'seal.svg', { type: 'image/svg+xml' }));
		fileInput.files = badTransfer.files;
		fileInput.dispatchEvent(new Event('change', { bubbles: true }));
		await expect
			.element(screen.getByRole('alert'))
			.toHaveTextContent('Select a PNG, JPEG, or WebP image.');
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();
		expect(recorder.calls).toBe(0);

		// Upload an opaque white-background seal PNG -> auto-enables white transparency knockout.
		const sealFile = await makeSealPngFile({ size: 320, whiteBackground: true });
		const goodTransfer = new DataTransfer();
		goodTransfer.items.add(sealFile);
		fileInput.files = goodTransfer.files;
		fileInput.dispatchEvent(new Event('change', { bubbles: true }));

		const preview = screen.getByLabelText('Stamp preview');
		await expect.element(preview).toBeVisible();
		const checkbox = screen.getByRole('checkbox', { name: 'Make white background transparent' });
		await expect.element(checkbox).toBeChecked();

		const previewCanvas = preview.element() as HTMLCanvasElement;
		expect(previewCanvas.width).toBe(256);
		expect(previewCanvas.height).toBe(256);
		await expect
			.poll(() => previewCanvas.getContext('2d')!.getImageData(0, 0, 1, 1).data[3])
			.toBe(0);

		// Toggling transparency off restores opaque white corner.
		await checkbox.click();
		await expect
			.poll(() => previewCanvas.getContext('2d')!.getImageData(0, 0, 1, 1).data[3])
			.toBe(255);

		// Clearing resets preview and disables confirm.
		await screen.getByRole('button', { name: 'Clear' }).click();
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled();

		// Re-select and confirm upload.
		const confirmTransfer = new DataTransfer();
		confirmTransfer.items.add(sealFile);
		fileInput.files = confirmTransfer.files;
		fileInput.dispatchEvent(new Event('change', { bubbles: true }));
		await expect.element(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled();
		expect(recorder.calls).toBe(0);

		await screen.getByRole('button', { name: 'Use this signature' }).click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();
		expect(recorder.calls).toBe(1);
		expect(screen.getByTestId('committed-signature').element().textContent).toBe(assetRef);
	} finally {
		recorder.restore();
	}
});

async function canvasPngFile(
	size: number,
	paint: (ctx: CanvasRenderingContext2D) => void
): Promise<File> {
	const canvas = document.createElement('canvas');
	canvas.width = size;
	canvas.height = size;
	paint(canvas.getContext('2d')!);
	const blob = await new Promise<Blob>((resolve) =>
		canvas.toBlob((result) => resolve(result!), 'image/png')
	);
	return new File([blob], 'seal.png', { type: 'image/png' });
}

function selectFile(input: HTMLInputElement, file: File): void {
	const transfer = new DataTransfer();
	transfer.items.add(file);
	input.files = transfer.files;
	input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function openStampUpload() {
	const screen = await render(SignatureCanvasTestHost, { recipientName: 'Alex Rivera' });
	await screen.getByRole('button', { name: 'Add signature' }).click();
	await screen.getByRole('tab', { name: 'Stamp' }).click();
	await screen.getByRole('button', { name: 'Upload image' }).click();
	const fileInput = screen.getByLabelText('Select seal image').element() as HTMLInputElement;
	const confirm = screen.getByRole('button', { name: 'Use this signature' });
	return { screen, fileInput, confirm };
}

test('a replacement seal image cannot be confirmed until it is the one on screen', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	const originalDecode = window.createImageBitmap;
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		selectFile(fileInput, await makeSealPngFile({ size: 64, whiteBackground: false }));
		await expect.element(confirm).toBeEnabled();

		let releaseDecode: () => void = () => {};
		const decodeHeld = new Promise<void>((resolve) => (releaseDecode = resolve));
		window.createImageBitmap = (async (source: ImageBitmapSource): Promise<ImageBitmap> => {
			await decodeHeld;
			return originalDecode(source);
		}) as typeof createImageBitmap;
		selectFile(fileInput, await makeSealPngFile({ size: 96, whiteBackground: false }));

		// The preview still shows the image being replaced, so neither picture may
		// be committed yet, and changing the outgoing one must not drop the new one.
		await expect.element(confirm).toBeDisabled();
		await expect
			.element(screen.getByRole('checkbox', { name: 'Make white background transparent' }))
			.toBeDisabled();
		expect(recorder.calls).toBe(0);

		releaseDecode();
		await expect.element(confirm).toBeEnabled();
		await confirm.click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();
		expect(recorder.calls).toBe(1);
		expect(decodePng(recorder.bodies[0]).width).toBe(96);
	} finally {
		window.createImageBitmap = originalDecode;
		recorder.restore();
	}
});

test('changing the background option cannot be confirmed until the preview has caught up', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	const originalToBlob = HTMLCanvasElement.prototype.toBlob;
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		selectFile(fileInput, await makeSealPngFile({ size: 96, whiteBackground: true }));
		await expect.element(confirm).toBeEnabled();

		let releaseEncode: () => void = () => {};
		const encodeHeld = new Promise<void>((resolve) => (releaseEncode = resolve));
		HTMLCanvasElement.prototype.toBlob = function (
			this: HTMLCanvasElement,
			...args: Parameters<typeof originalToBlob>
		): void {
			void encodeHeld.then(() => originalToBlob.apply(this, args));
		};
		await screen.getByRole('checkbox', { name: 'Make white background transparent' }).click();
		await expect.element(confirm).toBeDisabled();

		releaseEncode();
		await expect.element(confirm).toBeEnabled();
		await confirm.click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();
		// The background was kept, so the committed picture has no transparency.
		expect(decodePng(recorder.bodies[0]).alpha).toBeNull();
	} finally {
		HTMLCanvasElement.prototype.toBlob = originalToBlob;
		recorder.restore();
	}
});

test('a colourful image is shrunk until the signing server accepts it', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		// Smooth gradients compress far better as a PNG than as the image stream
		// the executed agreement carries, so the PNG size alone looks acceptable.
		const gradient = await canvasPngFile(256, (ctx) => {
			const image = ctx.createImageData(256, 256);
			for (let y = 0; y < 256; y += 1) {
				for (let x = 0; x < 256; x += 1) {
					const offset = (y * 256 + x) * 4;
					image.data[offset] = 128 + 90 * Math.sin(x / 37 + y / 91);
					image.data[offset + 1] = 128 + 90 * Math.sin(x / 53 - y / 47);
					image.data[offset + 2] = 128 + 90 * Math.cos(x / 71 + y / 33);
					image.data[offset + 3] = 255;
				}
			}
			ctx.putImageData(image, 0, 0);
		});
		selectFile(fileInput, gradient);
		await expect.element(confirm).toBeEnabled();
		await confirm.click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();

		expect(recorder.bodies[0].byteLength).toBeLessThanOrEqual(MAX_SIGNATURE_ASSET_BYTES);
		expect(emittedImageStreamBytes(decodePng(recorder.bodies[0]))).toBeLessThanOrEqual(
			MAX_SIGNATURE_EMITTED_IMAGE_BYTES
		);
	} finally {
		recorder.restore();
	}
});

/** A fictional round seal photographed on `paper`, lit from the top left. */
async function sealPhotoFile(paper: string, ink: string): Promise<File> {
	const size = 1200;
	const canvas = document.createElement('canvas');
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = paper;
	ctx.fillRect(0, 0, size, size);
	ctx.strokeStyle = ink;
	ctx.lineWidth = 40;
	ctx.beginPath();
	ctx.arc(size / 2, size / 2, 380, 0, Math.PI * 2);
	ctx.moveTo(size / 2, 360);
	ctx.lineTo(size / 2, 840);
	ctx.stroke();
	const light = ctx.createLinearGradient(0, 0, size, size);
	light.addColorStop(0, 'rgb(255 255 255)');
	light.addColorStop(1, 'rgb(200 200 200)');
	ctx.globalCompositeOperation = 'multiply';
	ctx.fillStyle = light;
	ctx.fillRect(0, 0, size, size);
	const blob = await new Promise<Blob>((resolve) =>
		canvas.toBlob((result) => resolve(result!), 'image/jpeg', 0.85)
	);
	return new File([blob], 'photo.jpg', { type: 'image/jpeg' });
}

test('a seal photographed on grey paper is stamped without the paper, as previewed', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		selectFile(fileInput, await sealPhotoFile('rgb(207 201 187)', '#bf2a20'));
		await expect.element(confirm).toBeEnabled();
		const checkbox = screen.getByRole('checkbox', { name: 'Make white background transparent' });
		await expect.element(checkbox).toBeChecked();

		const preview = screen.getByLabelText('Stamp preview').element() as HTMLCanvasElement;
		const alphaAt = (data: ArrayLike<number>, x: number, y: number): number =>
			data[(y * 256 + x) * 4 + 3];
		const shown = preview.getContext('2d')!.getImageData(0, 0, 256, 256).data;
		for (const [x, y] of [
			[2, 2],
			[253, 2],
			[2, 253],
			[253, 253],
			[90, 128]
		]) {
			expect(alphaAt(shown, x, y)).toBe(0);
		}
		expect(alphaAt(shown, 128, 128)).toBe(255);
		expect(alphaAt(shown, 128, 47)).toBe(255);

		await confirm.click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();
		const sent = decodePng(recorder.bodies[0]);
		expect([...sent.alpha!]).toEqual(
			Array.from({ length: 256 * 256 }, (_, index) => shown[index * 4 + 3])
		);
	} finally {
		recorder.restore();
	}
});

test('unticking the background option sends the photographed paper as it is', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		selectFile(fileInput, await sealPhotoFile('rgb(207 201 187)', '#bf2a20'));
		await expect.element(confirm).toBeEnabled();
		await screen.getByRole('checkbox', { name: 'Make white background transparent' }).click();
		await expect.element(confirm).toBeEnabled();
		await confirm.click();
		await expect.element(screen.getByRole('button', { name: 'Stamp applied' })).toBeVisible();

		const sent = decodePng(recorder.bodies[0]);
		expect(sent.alpha).toBeNull();
		expect(Math.abs(sent.samples[0] - 207)).toBeLessThan(6);
		expect(Math.abs(sent.samples[2] - 187)).toBeLessThan(6);
	} finally {
		recorder.restore();
	}
});

test('an image with nothing visible in it is refused instead of stamping an empty field', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		const blankPaper = await canvasPngFile(120, (ctx) => {
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, 120, 120);
		});
		const fullyTransparent = await canvasPngFile(120, () => {});
		const blankPhoto = await sealPhotoFile('rgb(207 201 187)', 'transparent');
		for (const file of [blankPaper, fullyTransparent, blankPhoto]) {
			// A usable image in between proves each refusal comes from its own file.
			selectFile(fileInput, await makeSealPngFile({ size: 96, whiteBackground: true }));
			await expect.element(confirm).toBeEnabled();
			selectFile(fileInput, file);
			await expect
				.element(screen.getByRole('alert'))
				.toHaveTextContent('No visible seal was found in this image. Try another image.');
			await expect.element(confirm).toBeDisabled();
		}
		expect(recorder.calls).toBe(0);
	} finally {
		recorder.restore();
	}
});

test('an unreadable image is refused, and clearing while an image is rendering stays quiet', async () => {
	const recorder = recordFetch(async () => jsonResponse(assetRef));
	const originalToBlob = HTMLCanvasElement.prototype.toBlob;
	try {
		const { screen, fileInput, confirm } = await openStampUpload();
		selectFile(
			fileInput,
			new File([new Uint8Array(500).fill(7)], 'broken.png', { type: 'image/png' })
		);
		await expect
			.element(screen.getByRole('alert'))
			.toHaveTextContent('Could not read this image. Try another file.');
		await expect.element(confirm).toBeDisabled();

		// Noise needs several sizes, so the render is still running when the signer
		// clears it and its decoded source is released.
		const noise = await canvasPngFile(256, (ctx) => {
			const image = ctx.createImageData(256, 256);
			for (let offset = 0; offset < image.data.length; offset += 65_536) {
				crypto.getRandomValues(image.data.subarray(offset, offset + 65_536));
			}
			ctx.putImageData(image, 0, 0);
		});
		selectFile(fileInput, noise);
		await expect.element(confirm).toBeEnabled();
		let releaseEncode: () => void = () => {};
		const encodeHeld = new Promise<void>((resolve) => (releaseEncode = resolve));
		HTMLCanvasElement.prototype.toBlob = function (
			this: HTMLCanvasElement,
			...args: Parameters<typeof originalToBlob>
		): void {
			void encodeHeld.then(() => originalToBlob.apply(this, args));
		};
		await screen.getByRole('checkbox', { name: 'Make white background transparent' }).click();
		await screen.getByRole('button', { name: 'Clear' }).click();
		releaseEncode();
		await new Promise((resolve) => setTimeout(resolve, 200));
		await expect.element(screen.getByRole('alert')).not.toBeInTheDocument();
		await expect.element(confirm).toBeDisabled();
		expect(recorder.calls).toBe(0);
	} finally {
		HTMLCanvasElement.prototype.toBlob = originalToBlob;
		recorder.restore();
	}
});

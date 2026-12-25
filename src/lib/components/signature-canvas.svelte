<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { IconUpload } from '@tabler/icons-svelte';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as Field from '$lib/components/ui/field';
	import { Input } from '$lib/components/ui/input';
	import { Spinner } from '$lib/components/ui/spinner';
	import * as Tabs from '$lib/components/ui/tabs';
	import * as m from '$lib/paraglide/messages';
	import { cn } from '$lib/utils';
	import {
		draftFromCommitted,
		isProblemOfType,
		isSignatureAssetRef,
		SIGNATURE_ASSET_EXPIRED_PROBLEM,
		withUploadNonce,
		type SignatureDraft,
		type SignatureImageOrigin,
		type SignatureMode
	} from './signature-draft';
	import {
		ALLOWED_STAMP_IMAGE_MIME_TYPES,
		decodeStampImageFile,
		defaultStampText,
		MAX_STAMP_TEXT_LENGTH,
		renderHankoToCanvas,
		renderUploadedStampToPng,
		STAMP_CANVAS_SIZE,
		validateStampImageFile,
		type DecodedStampSource,
		type RenderedStampPng,
		type StampRenderResult,
		type StampSubMode
	} from './signature-stamp';

	const CANVAS_WIDTH = 600;
	const CANVAS_HEIGHT = 200;
	const STROKE_COLOR = '#111827';
	const STROKE_WIDTH = 2.5;
	const STAMP_FILE_ACCEPT = ALLOWED_STAMP_IMAGE_MIME_TYPES.join(',');

	let {
		envelopeId,
		recipientId,
		recipientName = '',
		signatureDisplayName,
		value = $bindable(''),
		imageOrigin = $bindable(null),
		disabled = false,
		invalid = false,
		label = '',
		triggerClass = '',
		id
	}: {
		envelopeId: string;
		recipientId: string;
		recipientName?: string;
		/** Sender's suggested typed signature, which the signer may edit before confirming. */
		signatureDisplayName?: string;
		value?: string;
		/** How the image named by `value` was made; bind it to survive a remount. */
		imageOrigin?: SignatureImageOrigin | null;
		disabled?: boolean;
		invalid?: boolean;
		/** Accessible name for the trigger when it is an overlay box on a page. */
		label?: string;
		triggerClass?: string;
		id: string;
	} = $props();

	let open = $state(false);
	let mode = $state<SignatureMode>('type');
	let typedValue = $state('');
	/**
	 * An asset the field already committed, carried into the dialog so an
	 * unchanged drawn or stamped signature can be re-confirmed without a second
	 * upload. Any new stroke, text edit, upload change, clear, or mode switch
	 * discards it: reusing it after the preview changed would commit a picture
	 * the signer no longer sees.
	 */
	let committedAssetRef = $state('');
	let canvasElement = $state<HTMLCanvasElement | null>(null);
	let typedInput = $state<HTMLInputElement | null>(null);
	let hasDrawing = $state(false);
	let drawing = $state(false);

	let stampSubMode = $state<StampSubMode>('generate');
	let stampText = $state('');
	let stampCanvasElement = $state<HTMLCanvasElement | null>(null);
	let uploadCanvasElement = $state<HTMLCanvasElement | null>(null);
	let stampFileInput = $state<HTMLInputElement | null>(null);
	let uploadedSource = $state<DecodedStampSource | null>(null);
	let uploadedPreview = $state<RenderedStampPng | null>(null);
	let removeWhiteBackground = $state(false);
	let stampFileError = $state<string | null>(null);
	let stampProcessToken = $state(0);
	/**
	 * What is being rendered, if anything. The preview still shows the previous
	 * picture then, so confirming waits: the signer must see the exact image
	 * that is committed.
	 */
	let stampProcessing = $state<'file' | 'background' | null>(null);

	let uploadPending = $state(false);
	let uploadError = $state<string | null>(null);
	/**
	 * Incremented by every action that invalidates an in-flight upload. A
	 * response that arrives with a stale token is discarded rather than
	 * committed, so a slow network cannot resurrect a drawing or stamp the
	 * signer cleared, replaced, or cancelled.
	 */
	let uploadToken = $state(0);

	const canConfirm = $derived(
		!uploadPending &&
			(mode === 'type'
				? typedValue.trim().length > 0
				: mode === 'draw'
					? hasDrawing || isSignatureAssetRef(committedAssetRef)
					: stampSubMode === 'generate'
						? stampText.trim().length > 0
						: stampProcessing === null &&
							(uploadedPreview !== null || isSignatureAssetRef(committedAssetRef)))
	);

	$effect(() => {
		if (!open || mode !== 'stamp' || stampSubMode !== 'generate') return;
		if (!stampCanvasElement) return;
		renderHankoToCanvas(stampCanvasElement, stampText);
	});

	$effect(() => {
		if (!open || mode !== 'stamp' || stampSubMode !== 'upload') return;
		if (!uploadCanvasElement || !uploadedPreview) return;
		uploadCanvasElement.width = uploadedPreview.width;
		uploadCanvasElement.height = uploadedPreview.height;
		const ctx = uploadCanvasElement.getContext('2d');
		if (!ctx) return;
		ctx.clearRect(0, 0, uploadedPreview.width, uploadedPreview.height);
		ctx.drawImage(uploadedPreview.canvas, 0, 0);
	});

	onDestroy(clearUploadedStamp);

	function triggerText(): string {
		if (isSignatureAssetRef(value)) {
			return imageOrigin?.kind === 'stamp'
				? m.signature_trigger_stamp()
				: m.signature_trigger_drawn();
		}
		if (value.trim().length > 0) return value;
		return m.signature_trigger_empty();
	}

	function suggestedName(): string {
		return signatureDisplayName ?? recipientName;
	}

	function clearUploadedStamp(): void {
		stampProcessToken += 1;
		stampProcessing = null;
		uploadedSource?.close();
		uploadedSource = null;
		uploadedPreview = null;
		removeWhiteBackground = false;
		stampFileError = null;
		if (stampFileInput) stampFileInput.value = '';
	}

	function applyDraft(draft: SignatureDraft): void {
		clearUploadedStamp();
		const stamp = isSignatureAssetRef(value) && imageOrigin?.kind === 'stamp' ? imageOrigin : null;
		mode = stamp ? 'stamp' : draft.mode;
		typedValue = draft.typedValue;
		committedAssetRef = draft.assetRef;
		stampSubMode = stamp?.subMode ?? 'generate';
		stampText = stamp?.text || defaultStampText(suggestedName());
		hasDrawing = false;
		drawing = false;
		uploadPending = false;
		uploadError = null;
		uploadToken += 1;
		const ctx = canvasElement?.getContext('2d');
		if (ctx) ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
	}

	function handleOpenChange(next: boolean): void {
		open = next;
		// Closing for any reason -- Cancel, Escape, the overlay, the close
		// button -- abandons the draft and any upload it started. Only the
		// confirm button ever writes to `value`.
		if (!next) {
			uploadToken += 1;
			clearUploadedStamp();
		}
		if (next) applyDraft(draftFromCommitted(value, suggestedName()));
	}

	async function handleOpenAutoFocus(event: Event): Promise<void> {
		if (mode !== 'type') return;
		event.preventDefault();
		await tick();
		typedInput?.focus();
	}

	function context(): CanvasRenderingContext2D | null {
		return canvasElement?.getContext('2d') ?? null;
	}

	function pointFromEvent(event: PointerEvent): { x: number; y: number } {
		const rect = (event.currentTarget as HTMLCanvasElement).getBoundingClientRect();
		const scaleX = CANVAS_WIDTH / rect.width;
		const scaleY = CANVAS_HEIGHT / rect.height;
		return {
			x: (event.clientX - rect.left) * scaleX,
			y: (event.clientY - rect.top) * scaleY
		};
	}

	/** Drawing is local. Nothing leaves the browser until the signer confirms. */
	function handlePointerDown(event: PointerEvent): void {
		if (disabled) return;
		const ctx = context();
		if (!ctx) return;
		(event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId);
		discardDraftAsset();
		drawing = true;
		const point = pointFromEvent(event);
		ctx.strokeStyle = STROKE_COLOR;
		ctx.lineWidth = STROKE_WIDTH;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		ctx.beginPath();
		ctx.moveTo(point.x, point.y);
	}

	function handlePointerMove(event: PointerEvent): void {
		if (!drawing || disabled) return;
		const ctx = context();
		if (!ctx) return;
		const point = pointFromEvent(event);
		ctx.lineTo(point.x, point.y);
		ctx.stroke();
		hasDrawing = true;
	}

	function handlePointerUp(): void {
		drawing = false;
	}

	function discardDraftAsset(): void {
		uploadToken += 1;
		uploadPending = false;
		uploadError = null;
		committedAssetRef = '';
	}

	function clearCanvas(): void {
		discardDraftAsset();
		const ctx = context();
		if (ctx) ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
		hasDrawing = false;
		drawing = false;
	}

	function clearStampUpload(): void {
		discardDraftAsset();
		clearUploadedStamp();
	}

	function postSignatureBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
		return fetch(
			`/api/v1/signing/signature-assets?envelopeId=${encodeURIComponent(envelopeId)}&recipientId=${encodeURIComponent(recipientId)}`,
			{
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'image/png' },
				body: bytes
			}
		);
	}

	function randomNonce(): string {
		return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte: number): string =>
			byte.toString(16).padStart(2, '0')
		).join('');
	}

	async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array<ArrayBuffer>> {
		const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
		if (!blob) throw new Error('canvas produced no image data');
		return new Uint8Array(await blob.arrayBuffer());
	}

	/**
	 * Uploads PNG bytes and returns the asset reference, or null when the
	 * attempt failed or was invalidated while in flight. Only an explicit
	 * "these exact bytes expired" refusal is retried, once, with the same
	 * picture carrying a fresh nonce chunk (and so a fresh content hash).
	 */
	async function uploadPngBytes(
		bytes: Uint8Array<ArrayBuffer>,
		token: number,
		failureMessage: string
	): Promise<string | null> {
		try {
			let response = await postSignatureBytes(bytes);
			if (await isProblemOfType(response, SIGNATURE_ASSET_EXPIRED_PROBLEM)) {
				if (token !== uploadToken || !open) return null;
				const fresh: Uint8Array<ArrayBuffer> | null = withUploadNonce(bytes, randomNonce());
				if (!fresh) throw new Error('canvas produced an unexpected PNG layout');
				response = await postSignatureBytes(fresh);
			}
			if (!response.ok) throw new Error(`upload failed with status ${response.status}`);
			const data = (await response.json()) as { assetRef: string };
			if (token !== uploadToken || !open) return null;
			if (typeof data.assetRef !== 'string' || !isSignatureAssetRef(data.assetRef)) {
				throw new Error('upload returned an invalid asset reference');
			}
			return data.assetRef;
		} catch {
			if (token !== uploadToken || !open) return null;
			uploadError = failureMessage;
			return null;
		}
	}

	function handleModeChange(next: string): void {
		const requested: SignatureMode = next === 'draw' ? 'draw' : next === 'stamp' ? 'stamp' : 'type';
		if (requested === mode) return;
		// Switching modes abandons whatever the other mode was holding, in-flight
		// upload included, so a confirm can only ever commit what is on screen.
		discardDraftAsset();
		hasDrawing = false;
		stampFileError = null;
		mode = requested;
		if (requested === 'stamp' && stampText.trim().length === 0) {
			stampText = defaultStampText(suggestedName());
		}
	}

	function handleStampSubModeChange(next: StampSubMode): void {
		if (next === stampSubMode) return;
		discardDraftAsset();
		stampFileError = null;
		stampSubMode = next;
	}

	function handleStampTextInput(): void {
		discardDraftAsset();
	}

	async function handleStampFileChange(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file: File | undefined = input.files?.[0];
		if (!file) return;

		discardDraftAsset();
		stampFileError = null;
		const validation = validateStampImageFile(file);
		if (!validation.ok) {
			clearUploadedStamp();
			stampFileError =
				validation.reason === 'unsupported_type'
					? m.signature_stamp_invalid_type()
					: m.signature_stamp_file_too_large();
			return;
		}

		const token: number = beginStampProcessing('file');
		let decoded: DecodedStampSource;
		try {
			decoded = await decodeStampImageFile(file);
		} catch {
			if (token === stampProcessToken) failStampImage(m.signature_stamp_decode_failed());
			return;
		}
		if (token !== stampProcessToken) {
			decoded.close();
			return;
		}

		const autoRemoveWhite: boolean = decoded.hasOpaqueWhiteBackground;
		const rendered: StampRenderResult | null = await tryRenderStamp(decoded, autoRemoveWhite);
		if (token !== stampProcessToken || !rendered?.ok) {
			decoded.close();
			if (token === stampProcessToken) failStampImage(stampRenderFailureMessage(rendered));
			return;
		}

		uploadedSource?.close();
		uploadedSource = decoded;
		removeWhiteBackground = autoRemoveWhite;
		uploadedPreview = rendered.stamp;
		stampProcessing = null;
	}

	async function handleRemoveWhiteBgChange(checked: boolean): Promise<void> {
		removeWhiteBackground = checked;
		discardDraftAsset();
		stampFileError = null;
		const source = uploadedSource;
		if (!source) return;

		const token: number = beginStampProcessing('background');
		const rendered: StampRenderResult | null = await tryRenderStamp(source, checked);
		if (token !== stampProcessToken) return;
		if (!rendered?.ok) {
			failStampImage(stampRenderFailureMessage(rendered));
			return;
		}
		uploadedPreview = rendered.stamp;
		stampProcessing = null;
	}

	/** Supersedes any image still being processed and holds confirm until this one is shown. */
	function beginStampProcessing(work: 'file' | 'background'): number {
		stampProcessToken += 1;
		stampProcessing = work;
		return stampProcessToken;
	}

	function failStampImage(message: string): void {
		clearUploadedStamp();
		stampFileError = message;
	}

	/** Returns null when the browser could not render the image, including one closed meanwhile. */
	async function tryRenderStamp(
		source: DecodedStampSource,
		removeBackground: boolean
	): Promise<StampRenderResult | null> {
		try {
			return await renderUploadedStampToPng(source, { removeWhiteBackground: removeBackground });
		} catch {
			return null;
		}
	}

	function stampRenderFailureMessage(result: StampRenderResult | null): string {
		if (result === null || result.ok) return m.signature_stamp_decode_failed();
		return result.reason === 'blank' ? m.signature_stamp_blank() : m.signature_stamp_too_complex();
	}

	async function confirmSignature(): Promise<void> {
		if (uploadPending || disabled) return;
		if (mode === 'type') {
			const trimmed: string = typedValue.trim();
			if (trimmed.length === 0) return;
			imageOrigin = null;
			value = trimmed;
			open = false;
			return;
		}

		if (mode === 'draw') {
			if (hasDrawing) {
				if (!canvasElement) return;
				const token: number = uploadToken;
				uploadPending = true;
				uploadError = null;
				let assetRef: string | null = null;
				try {
					const bytes = await canvasToPngBytes(canvasElement);
					assetRef = await uploadPngBytes(bytes, token, m.signature_canvas_upload_failed());
				} catch {
					if (token === uploadToken && open) uploadError = m.signature_canvas_upload_failed();
				}
				if (token === uploadToken) uploadPending = false;
				// A stale token means the signer cleared, redrew, switched modes, or
				// closed the dialog while this was in flight; committing now would
				// attach an asset that no longer matches the canvas.
				if (assetRef === null || token !== uploadToken || !open) return;
				imageOrigin = { kind: 'draw' };
				value = assetRef;
				open = false;
				return;
			}

			if (isSignatureAssetRef(committedAssetRef)) {
				value = committedAssetRef;
				open = false;
			}
			return;
		}

		// Stamp mode: reuse an unchanged committed stamp asset ref without a second upload.
		if (isSignatureAssetRef(committedAssetRef)) {
			value = committedAssetRef;
			open = false;
			return;
		}

		const token: number = uploadToken;
		let bytes: Uint8Array<ArrayBuffer>;
		if (stampSubMode === 'generate') {
			if (stampText.trim().length === 0 || !stampCanvasElement) return;
			renderHankoToCanvas(stampCanvasElement, stampText);
			uploadPending = true;
			uploadError = null;
			try {
				bytes = await canvasToPngBytes(stampCanvasElement);
			} catch {
				if (token === uploadToken) {
					uploadPending = false;
					if (open) uploadError = m.signature_stamp_upload_failed();
				}
				return;
			}
		} else {
			if (!uploadedPreview || stampProcessing !== null) return;
			uploadPending = true;
			uploadError = null;
			bytes = uploadedPreview.bytes;
		}

		const assetRef: string | null = await uploadPngBytes(
			bytes,
			token,
			m.signature_stamp_upload_failed()
		);
		if (token === uploadToken) uploadPending = false;
		if (assetRef === null || token !== uploadToken || !open) return;
		imageOrigin = {
			kind: 'stamp',
			subMode: stampSubMode,
			text: stampSubMode === 'generate' ? stampText.trim() : ''
		};
		value = assetRef;
		clearUploadedStamp();
		open = false;
	}
</script>

<Dialog.Root {open} onOpenChange={handleOpenChange}>
	<Dialog.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				{id}
				variant="outline"
				class={cn('min-h-[44px] w-full justify-start', triggerClass)}
				{disabled}
				aria-label={label.length > 0 ? `${label}: ${triggerText()}` : undefined}
				aria-invalid={invalid || undefined}
			>
				<span class="truncate">{triggerText()}</span>
			</Button>
		{/snippet}
	</Dialog.Trigger>
	<Dialog.Content
		class="sm:max-w-lg"
		closeLabel={m.signature_dialog_close()}
		onOpenAutoFocus={handleOpenAutoFocus}
	>
		<Dialog.Header>
			<Dialog.Title>{m.signature_dialog_title()}</Dialog.Title>
			<Dialog.Description>{m.signature_dialog_description()}</Dialog.Description>
		</Dialog.Header>
		<Field.FieldGroup>
			<Field.Field>
				<Tabs.Root value={mode} onValueChange={handleModeChange}>
					<Tabs.List>
						<Tabs.Trigger value="type">{m.signature_canvas_tab_type()}</Tabs.Trigger>
						<Tabs.Trigger value="draw">{m.signature_canvas_tab_draw()}</Tabs.Trigger>
						<Tabs.Trigger value="stamp">{m.signature_canvas_tab_stamp()}</Tabs.Trigger>
					</Tabs.List>
					<Tabs.Content value="type">
						<Field.Field>
							<Field.FieldLabel for={`${id}-typed`}>
								{m.signature_canvas_typed_label()}
							</Field.FieldLabel>
							<Input
								id={`${id}-typed`}
								bind:ref={typedInput}
								bind:value={typedValue}
								placeholder={m.signature_canvas_typed_placeholder()}
								maxlength={200}
								aria-describedby={signatureDisplayName !== undefined
									? `${id}-typed-suggestion`
									: undefined}
								{disabled}
							/>
							{#if signatureDisplayName !== undefined}
								<Field.FieldDescription id={`${id}-typed-suggestion`}>
									{m.signature_canvas_typed_suggestion_hint()}
								</Field.FieldDescription>
							{/if}
						</Field.Field>
					</Tabs.Content>
					<Tabs.Content value="draw">
						<Field.Field data-invalid={uploadError ? true : undefined}>
							<p id={`${id}-instructions`} class="text-sm text-muted-foreground">
								{m.signature_canvas_instructions()}
							</p>
							<canvas
								bind:this={canvasElement}
								width={CANVAS_WIDTH}
								height={CANVAS_HEIGHT}
								tabindex="0"
								aria-label={m.signature_canvas_label()}
								aria-describedby={`${id}-instructions`}
								aria-invalid={uploadError ? true : undefined}
								class="max-w-full touch-none rounded-2xl border bg-background"
								style="aspect-ratio: {CANVAS_WIDTH} / {CANVAS_HEIGHT}; width: 100%;"
								onpointerdown={handlePointerDown}
								onpointermove={handlePointerMove}
								onpointerup={handlePointerUp}
								onpointercancel={handlePointerUp}
							></canvas>
							<div class="flex flex-wrap items-center gap-3">
								<Button type="button" variant="outline" size="sm" onclick={clearCanvas} {disabled}>
									{m.signature_canvas_clear()}
								</Button>
								{#if uploadPending}
									<span class="flex items-center gap-1 text-sm text-muted-foreground">
										<Spinner data-icon="inline-start" />{m.signature_canvas_uploading()}
									</span>
								{:else if uploadError}
									<Field.FieldError>{uploadError}</Field.FieldError>
								{:else if hasDrawing}
									<span class="text-sm text-muted-foreground">{m.signature_canvas_drawn()}</span>
								{:else if isSignatureAssetRef(committedAssetRef)}
									<span class="text-sm text-muted-foreground">{m.signature_canvas_ready()}</span>
								{:else}
									<span class="text-sm text-muted-foreground">{m.signature_canvas_empty()}</span>
								{/if}
							</div>
						</Field.Field>
					</Tabs.Content>
					<Tabs.Content value="stamp">
						<div class="flex flex-col gap-4 pt-2">
							<div class="inline-flex w-fit rounded-lg border bg-muted/40 p-0.5" role="group">
								<Button
									type="button"
									size="sm"
									variant={stampSubMode === 'generate' ? 'secondary' : 'ghost'}
									aria-pressed={stampSubMode === 'generate'}
									onclick={() => handleStampSubModeChange('generate')}
									{disabled}
								>
									{m.signature_stamp_mode_generate()}
								</Button>
								<Button
									type="button"
									size="sm"
									variant={stampSubMode === 'upload' ? 'secondary' : 'ghost'}
									aria-pressed={stampSubMode === 'upload'}
									onclick={() => handleStampSubModeChange('upload')}
									{disabled}
								>
									{m.signature_stamp_mode_upload()}
								</Button>
							</div>

							{#if stampSubMode === 'generate'}
								<div class="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
									<div
										class="flex size-36 shrink-0 items-center justify-center rounded-2xl border p-2"
										style="background-image: conic-gradient(var(--muted) 90deg, var(--background) 90deg 180deg, var(--muted) 180deg 270deg, var(--background) 270deg); background-size: 16px 16px;"
									>
										<canvas
											bind:this={stampCanvasElement}
											width={STAMP_CANVAS_SIZE}
											height={STAMP_CANVAS_SIZE}
											aria-label={m.signature_stamp_preview_label()}
											class="size-full object-contain"
										></canvas>
									</div>
									<div class="flex w-full min-w-0 flex-1 flex-col gap-3">
										<Field.Field data-invalid={uploadError ? true : undefined}>
											<Field.FieldLabel for={`${id}-stamp-text`}>
												{m.signature_stamp_text_label()}
											</Field.FieldLabel>
											<Input
												id={`${id}-stamp-text`}
												bind:value={stampText}
												placeholder={m.signature_stamp_text_placeholder()}
												maxlength={MAX_STAMP_TEXT_LENGTH}
												oninput={handleStampTextInput}
												{disabled}
											/>
											{#if uploadError}
												<Field.FieldError>{uploadError}</Field.FieldError>
											{:else if stampText.trim().length === 0}
												<p class="text-sm text-muted-foreground">{m.signature_stamp_empty()}</p>
											{/if}
										</Field.Field>
									</div>
								</div>
							{:else}
								<Field.Field data-invalid={stampFileError || uploadError ? true : undefined}>
									<input
										id={`${id}-stamp-file`}
										bind:this={stampFileInput}
										type="file"
										accept={STAMP_FILE_ACCEPT}
										class="sr-only"
										aria-label={m.signature_stamp_upload_label()}
										onchange={(event) => void handleStampFileChange(event)}
										{disabled}
									/>

									{#if uploadedPreview}
										<div class="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
											<div
												class="flex size-36 shrink-0 items-center justify-center rounded-2xl border p-2"
												style="background-image: conic-gradient(var(--muted) 90deg, var(--background) 90deg 180deg, var(--muted) 180deg 270deg, var(--background) 270deg); background-size: 16px 16px;"
											>
												<canvas
													bind:this={uploadCanvasElement}
													aria-label={m.signature_stamp_preview_label()}
													class="max-h-full max-w-full object-contain"
												></canvas>
											</div>
											<div class="flex flex-1 flex-col gap-3">
												<label class="flex cursor-pointer items-center gap-2 text-sm">
													<Checkbox
														id={`${id}-stamp-white-bg`}
														checked={removeWhiteBackground}
														disabled={disabled || stampProcessing === 'file'}
														onCheckedChange={(checked) =>
															void handleRemoveWhiteBgChange(checked === true)}
													/>
													<span>{m.signature_stamp_remove_white_bg()}</span>
												</label>
												<div class="flex flex-wrap items-center gap-2">
													<Button
														type="button"
														variant="outline"
														size="sm"
														onclick={() => stampFileInput?.click()}
														{disabled}
													>
														{m.signature_stamp_upload_replace()}
													</Button>
													<Button
														type="button"
														variant="outline"
														size="sm"
														onclick={clearStampUpload}
														{disabled}
													>
														{m.signature_canvas_clear()}
													</Button>
												</div>
											</div>
										</div>
									{:else}
										<div
											class="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed bg-muted/20 px-4 py-8 text-center"
										>
											<IconUpload class="size-5 text-muted-foreground" />
											<Button
												type="button"
												variant="outline"
												size="sm"
												onclick={() => stampFileInput?.click()}
												{disabled}
											>
												{m.signature_stamp_upload_label()}
											</Button>
											<span class="text-xs text-muted-foreground">
												{m.signature_stamp_upload_empty()}
											</span>
											{#if isSignatureAssetRef(committedAssetRef)}
												<span class="text-sm text-muted-foreground">
													{m.signature_stamp_uploaded_ready()}
												</span>
											{/if}
										</div>
									{/if}

									{#if stampFileError}
										<Field.FieldError>{stampFileError}</Field.FieldError>
									{:else if uploadError}
										<Field.FieldError>{uploadError}</Field.FieldError>
									{/if}
								</Field.Field>
							{/if}
						</div>
					</Tabs.Content>
				</Tabs.Root>
			</Field.Field>
		</Field.FieldGroup>
		<Dialog.Footer>
			<Dialog.Close>
				{#snippet child({ props })}
					<Button {...props} variant="outline" class="min-h-[44px]" {disabled}>
						{m.signature_dialog_cancel()}
					</Button>
				{/snippet}
			</Dialog.Close>
			<Button
				class="min-h-[44px]"
				disabled={disabled || !canConfirm}
				onclick={() => void confirmSignature()}
			>
				{#if uploadPending}
					<Spinner data-icon="inline-start" />
				{/if}
				{uploadPending ? m.signature_canvas_uploading() : m.signature_dialog_confirm()}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

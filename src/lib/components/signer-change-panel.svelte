<!--
	Shown before the documents are opened for signing, only when the sender lets
	this signer be changed: sign yourself, or hand the request to someone else.
	Nothing is recorded as viewed until the signer chooses to sign.
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { Button } from '$lib/components/ui/button';
	import * as Card from '$lib/components/ui/card';
	import * as Field from '$lib/components/ui/field';
	import { Input } from '$lib/components/ui/input';
	import { Spinner } from '$lib/components/ui/spinner';
	import * as m from '$lib/paraglide/messages';
	import {
		createSignerChangeClient,
		isValidSignerChangeDraft,
		type SignerChangeOutcome
	} from './signer-change';

	let {
		envelopeId,
		recipientId,
		documents,
		onsignself,
		onchanged,
		fetch: customFetch
	}: {
		envelopeId: string;
		recipientId: string;
		/** Session-protected PDF links, so the content can be checked before choosing. */
		documents: readonly { href: string; title: string }[];
		onsignself: () => void;
		/** The current link has stopped working. */
		onchanged?: () => void;
		fetch?: typeof fetch;
	} = $props();

	type Step = 'choose' | 'form' | 'confirm' | 'done' | 'closed';

	const client = untrack(() =>
		createSignerChangeClient({ envelopeId, recipientId, fetch: customFetch })
	);
	let step = $state<Step>('choose');
	let name = $state('');
	let email = $state('');
	let pending = $state(false);
	let failure = $state<SignerChangeOutcome | null>(null);
	let invalid = $state(false);
	let heading = $state<HTMLElement | null>(null);

	async function goTo(next: Step): Promise<void> {
		step = next;
		await tick();
		heading?.focus();
	}

	function review(event: SubmitEvent): void {
		event.preventDefault();
		failure = null;
		invalid = !isValidSignerChangeDraft({ name, email });
		if (!invalid) void goTo('confirm');
	}

	async function submit(): Promise<void> {
		if (pending) return;
		pending = true;
		failure = null;
		const outcome = await client.change({ name, email });
		pending = false;
		if (outcome === 'changed') {
			onchanged?.();
			await goTo('done');
		} else if (outcome === 'link_closed') {
			onchanged?.();
			await goTo('closed');
		} else {
			failure = outcome;
			invalid = outcome === 'invalid';
			if (outcome === 'recipient_conflict' || outcome === 'invalid') await goTo('form');
			if (outcome === 'not_available') await goTo('choose');
		}
	}
</script>

<Card.Root class="w-full">
	<Card.Header>
		<Card.Title>
			<h2 bind:this={heading} tabindex="-1" class="text-xl font-semibold outline-none">
				{#if step === 'done'}
					{m.signer_change_done_title()}
				{:else if step === 'closed'}
					{m.signer_change_closed_title()}
				{:else if step === 'choose'}
					{m.signer_change_choose_title()}
				{:else}
					{m.signer_change_form_title()}
				{/if}
			</h2>
		</Card.Title>
		{#if step === 'choose'}
			<Card.Description>{m.signer_change_choose_description()}</Card.Description>
		{/if}
	</Card.Header>
	<Card.Content class="flex flex-col gap-4">
		{#if failure === 'not_available'}
			<p class="text-sm text-destructive" role="alert">{m.signer_change_not_available()}</p>
		{/if}
		{#if step === 'choose'}
			<ul class="flex flex-col gap-1 text-sm">
				{#each documents as document (document.href)}
					<li>
						<a
							class="underline underline-offset-4"
							href={document.href}
							target="_blank"
							rel="noopener noreferrer"
							>{m.signer_change_open_document({ title: document.title })}</a
						>
					</li>
				{/each}
			</ul>
			<div class="flex flex-col gap-2 sm:flex-row">
				<Button class="min-h-[44px]" onclick={onsignself}>{m.signer_change_sign_self()}</Button>
				<Button
					class="min-h-[44px]"
					variant="outline"
					disabled={failure === 'not_available'}
					onclick={() => void goTo('form')}>{m.signer_change_ask_other()}</Button
				>
			</div>
		{:else if step === 'form'}
			<form class="flex flex-col gap-4" novalidate onsubmit={review}>
				<Field.Field>
					<Field.FieldLabel for="signer-change-name">{m.signer_change_name()}</Field.FieldLabel>
					<Input
						id="signer-change-name"
						bind:value={name}
						maxlength={200}
						autocomplete="off"
						aria-invalid={invalid || undefined}
					/>
				</Field.Field>
				<Field.Field>
					<Field.FieldLabel for="signer-change-email">{m.signer_change_email()}</Field.FieldLabel>
					<Input
						id="signer-change-email"
						type="email"
						bind:value={email}
						maxlength={320}
						autocomplete="off"
						aria-invalid={invalid || failure === 'recipient_conflict' || undefined}
					/>
				</Field.Field>
				{#if invalid}
					<p class="text-sm text-destructive" role="alert">{m.signer_change_invalid()}</p>
				{:else if failure === 'recipient_conflict'}
					<p class="text-sm text-destructive" role="alert">{m.signer_change_conflict()}</p>
				{/if}
				<div class="flex flex-col-reverse gap-2 sm:flex-row">
					<Button
						type="button"
						class="min-h-[44px]"
						variant="outline"
						onclick={() => void goTo('choose')}>{m.signer_change_back()}</Button
					>
					<Button type="submit" class="min-h-[44px]">{m.signer_change_review()}</Button>
				</div>
			</form>
		{:else if step === 'confirm'}
			<dl class="flex flex-col gap-1 text-sm">
				<dt class="text-muted-foreground">{m.signer_change_name()}</dt>
				<dd class="font-medium [overflow-wrap:anywhere]">{name.trim()}</dd>
				<dt class="text-muted-foreground">{m.signer_change_email()}</dt>
				<dd class="font-medium [overflow-wrap:anywhere]">{email.trim()}</dd>
			</dl>
			<p class="text-sm">{m.signer_change_warning()}</p>
			{#if failure === 'retry'}
				<p class="text-sm text-destructive" role="alert">{m.signer_change_retry()}</p>
			{/if}
			<div class="flex flex-col-reverse gap-2 sm:flex-row">
				<Button
					class="min-h-[44px]"
					variant="outline"
					disabled={pending}
					onclick={() => void goTo('form')}>{m.signer_change_back()}</Button
				>
				<Button class="min-h-[44px]" disabled={pending} onclick={() => void submit()}>
					{#if pending}<Spinner data-icon="inline-start" />{/if}
					{m.signer_change_submit()}
				</Button>
			</div>
		{:else if step === 'done'}
			<p class="text-sm" role="status">{m.signer_change_done({ name: name.trim() })}</p>
		{:else}
			<p class="text-sm" role="status">{m.signer_change_closed()}</p>
		{/if}
	</Card.Content>
</Card.Root>

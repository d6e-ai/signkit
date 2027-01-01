import { expect, test } from 'vitest';
import { render } from 'vitest-browser-svelte';
import type { RecipientPlacedField } from '$lib/application/signing/recipient-workspace';
import SignPage from './[envelopeId]/+page.svelte';
import type { PageData } from './[envelopeId]/$types';

const signatureField: RecipientPlacedField = {
	id: '01910000-0000-7000-8000-000000000003',
	documentId: 'legacy',
	fieldType: 'signature',
	label: 'Your signature',
	required: true,
	geometry: { page: 1, x: 0.12, y: 0.34, width: 0.3, height: 0.06 }
};

function data(overrides: Partial<{ role: 'signer' | 'viewer' }> = {}): PageData {
	return {
		state: 'active',
		access: {
			envelopeId: '01910000-0000-7000-8000-000000000001',
			recipientId: '01910000-0000-7000-8000-000000000002',
			recipientName: 'Alex Rivera',
			role: overrides.role ?? 'viewer',
			locale: 'en',
			recipientStatus: 'viewed',
			envelopeTitle: 'Browser fixture',
			envelopeStatus: 'in_progress',
			expiresAt: '2026-09-12T00:00:00.000Z'
		},
		documents: [
			{
				documentId: 'legacy',
				position: 0,
				title: 'agreement',
				kind: 'legacy' as const,
				pageCount: 1,
				pageWidth: 595.28,
				pageHeight: 841.89
			}
		],
		source: 'legacy' as const,
		fields: overrides.role === 'signer' ? [signatureField] : [],
		fieldGeneration: 1,
		branding: null
	} as PageData;
}

test('hydrates the signing surface without active or remote document content', async () => {
	const screen = await render(SignPage, { data: data() });
	const container: HTMLElement = screen.container;

	// No inline document markup at all: the agreement only ever arrives as a
	// rendered PDF over the session-protected endpoint.
	expect(container.querySelector('script')).toBeNull();
	expect(container.querySelector('img')).toBeNull();
	expect(container.querySelector('[onerror]')).toBeNull();
	expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
	expect(container.textContent).not.toContain('Exact Markdown source for verification.');
	expect(container.textContent).not.toContain('External images are omitted');
	expect(container.textContent).not.toContain('Markdown');
	expect(container.textContent).toContain('Action required');
	expect(container.textContent).not.toContain('Viewed');

	// Every request the page makes stays on this origin.
	expect(
		performance
			.getEntriesByType('resource')
			.some((entry: PerformanceEntry): boolean => !entry.name.startsWith(window.location.origin))
	).toBe(false);
});

test('offers the decline action once, inside the agreement summary card', async () => {
	const screen = await render(SignPage, { data: { ...data({ role: 'signer' }) } });
	const buttons = screen.container.querySelectorAll('button');
	const declineButtons = [...buttons].filter(
		(button: Element): boolean => button.textContent?.trim() === 'Decline request'
	);
	expect(declineButtons).toHaveLength(1);
	await expect.element(screen.getByRole('button', { name: 'Decline request' })).toBeVisible();
});

test('records no view until a signer who may be changed chooses to sign', async () => {
	const viewed: string[] = [];
	const original: typeof fetch = window.fetch;
	window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url: string = String(input);
		if (url.includes('/signing/viewed')) {
			viewed.push(url);
			return new Response('{}', { status: 200 });
		}
		return original(input, init);
	}) as typeof fetch;
	try {
		const base = data({ role: 'signer' });
		if (base.state !== 'active') throw new Error('fixture must be active');
		const screen = await render(SignPage, {
			data: {
				...base,
				access: { ...base.access, recipientStatus: 'pending', signerChangeAvailable: true }
			} as PageData
		});
		await expect.element(screen.getByRole('button', { name: 'Ask someone else' })).toBeVisible();
		expect(screen.container.querySelector('#agreement-documents')).toBeNull();
		expect(viewed).toHaveLength(0);

		await screen.getByRole('button', { name: 'Sign it myself' }).click();
		await expect.poll(() => viewed.length).toBe(1);
		expect(screen.container.querySelector('#agreement-documents')).not.toBeNull();
	} finally {
		window.fetch = original;
	}
});

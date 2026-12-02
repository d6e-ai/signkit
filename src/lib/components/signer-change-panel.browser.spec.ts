import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import SignerChangePanel from './signer-change-panel.svelte';

const envelopeId: string = '01910000-0000-7000-8000-000000000001';
const recipientId: string = '01910000-0000-7000-8000-000000000002';

function props(response: () => Response) {
	return {
		envelopeId,
		recipientId,
		documents: [{ href: `/sign/${envelopeId}/agreement.pdf`, title: 'agreement' }],
		onsignself: vi.fn(),
		onchanged: vi.fn(),
		fetch: vi.fn(async () => response()) as unknown as typeof fetch
	};
}

test('asks for confirmation before handing the request to someone else', async () => {
	const input = props(() =>
		Response.json({
			signerChanged: { envelopeId, recipientId, changedAt: '2026-11-02T00:00:00.000Z' }
		})
	);
	const screen = await render(SignerChangePanel, input);
	await expect.element(screen.getByRole('link', { name: /agreement/ })).toBeVisible();

	await screen.getByRole('button', { name: 'Ask someone else' }).click();
	await screen.getByRole('button', { name: 'Review' }).click();
	await expect.element(screen.getByRole('alert')).toBeVisible();

	await screen.getByLabelText('Full name').fill('President');
	await screen.getByLabelText('Email address').fill('p@example.test');
	await screen.getByRole('button', { name: 'Review' }).click();
	await expect.element(screen.getByText('p@example.test')).toBeVisible();
	expect(input.fetch).not.toHaveBeenCalled();

	await screen.getByRole('button', { name: 'Ask this person' }).click();
	await expect.element(screen.getByText(/We are emailing President/)).toBeVisible();
	expect(input.fetch).toHaveBeenCalledOnce();
	expect(input.onchanged).toHaveBeenCalledOnce();
	expect(input.onsignself).not.toHaveBeenCalled();
});

test('returns to the choice when the signer can no longer be changed', async () => {
	const input = props(
		() =>
			new Response(
				JSON.stringify({
					type: 'urn:signkit:problem:signer-change-already-opened',
					title: 't',
					status: 409,
					detail: 'd'
				}),
				{ status: 409, headers: { 'content-type': 'application/problem+json' } }
			)
	);
	const screen = await render(SignerChangePanel, input);
	await screen.getByRole('button', { name: 'Ask someone else' }).click();
	await screen.getByLabelText('Full name').fill('President');
	await screen.getByLabelText('Email address').fill('p@example.test');
	await screen.getByRole('button', { name: 'Review' }).click();
	await screen.getByRole('button', { name: 'Ask this person' }).click();
	await expect.element(screen.getByRole('alert')).toBeVisible();
	await expect.element(screen.getByRole('button', { name: 'Ask someone else' })).toBeDisabled();
	await screen.getByRole('button', { name: 'Sign it myself' }).click();
	expect(input.onsignself).toHaveBeenCalledOnce();
});

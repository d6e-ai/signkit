import { describe, expect, it } from 'vitest';
import { AesGcmInstanceInvitationDeliveryPayloadSealer } from './instance-invitation-delivery-payload';

function key(seed: number): string {
	return btoa(
		String.fromCharCode(...Array.from({ length: 32 }, (_, index: number): number => index + seed))
	);
}

const context = {
	invitationId: '01900000-0000-7000-8000-000000000001',
	deliveryId: '01900000-0000-7000-8000-000000000002'
};
const payload = { email: 'invitee@example.com', token: `ski1_${'a'.repeat(43)}` };

describe('AesGcmInstanceInvitationDeliveryPayloadSealer', () => {
	it('round trips encrypted email and token without exposing either in ciphertext', async () => {
		const sealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const sealed = await sealer.seal(payload, context);
		expect(sealed.sealedPayload).toMatch(/^skiod1_/);
		expect(sealed.sealedPayload).not.toContain(payload.email);
		expect(sealed.sealedPayload).not.toContain(payload.token);
		expect(sealed.sealedPayloadSha256).toMatch(/^[0-9a-f]{64}$/);
		await expect(sealer.open(sealed.sealedPayload, context, sealed.sealingKeyId)).resolves.toEqual(
			payload
		);
	});

	it('rejects ciphertext copied to another durable delivery row', async () => {
		const sealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const sealed = await sealer.seal(payload, context);
		await expect(
			sealer.open(
				sealed.sealedPayload,
				{ ...context, deliveryId: '01900000-0000-7000-8000-000000000003' },
				sealed.sealingKeyId
			)
		).rejects.toThrow('authentication failed');
	});

	it('opens outstanding payloads through the configured previous key', async () => {
		const oldSealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const sealed = await oldSealer.seal(payload, context);
		const rotated = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(2), key(1));
		expect(await rotated.isKnownSealingKeyId(sealed.sealingKeyId)).toBe(true);
		await expect(rotated.open(sealed.sealedPayload, context, sealed.sealingKeyId)).resolves.toEqual(
			payload
		);
	});

	it('keys request fingerprints, binds email/role/locale, and supports rotation replay', async () => {
		const oldSealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const request = {
			email: 'invitee@example.com',
			role: 'member' as const,
			locale: 'ja' as const
		};
		const oldFingerprint = await oldSealer.fingerprintRequest(request);
		expect(oldFingerprint.active).toMatch(/^[0-9a-f]{64}$/);
		expect(oldFingerprint.active).not.toContain(request.email);
		expect((await oldSealer.fingerprintRequest({ ...request, locale: 'en' })).active).not.toBe(
			oldFingerprint.active
		);
		expect(
			(await oldSealer.fingerprintRequest({ ...request, email: 'other@example.com' })).active
		).not.toBe(oldFingerprint.active);

		const rotated = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(2), key(1));
		const rotatedFingerprints = await rotated.fingerprintRequest(request);
		expect(rotatedFingerprints.active).not.toBe(oldFingerprint.active);
		expect(rotatedFingerprints.previous).toBe(oldFingerprint.active);
	});

	it('keeps brandless request fingerprints unchanged and binds a named console brand', async () => {
		const sealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const request = {
			email: 'invitee@example.com',
			role: 'member' as const,
			locale: 'ja' as const
		};
		// Pinned from the fingerprint before brands existed: stored receipts
		// for brandless requests must keep matching their replays.
		expect((await sealer.fingerprintRequest(request)).active).toBe(
			'79c45fec0828fbbbb5fb2996d5e74188ab118d23c05aaa1bc5774cdd95e35ba1'
		);
		const branded = (await sealer.fingerprintRequest({ ...request, brand: 'console' })).active;
		expect(branded).toMatch(/^[0-9a-f]{64}$/);
		expect(branded).not.toBe('79c45fec0828fbbbb5fb2996d5e74188ab118d23c05aaa1bc5774cdd95e35ba1');
		expect(
			(await sealer.fingerprintRequest({ ...request, brand: '1sbc-console' })).active
		).not.toBe(branded);
	});

	it('keys recipient lookups by email alone, purpose-separated, with rotation', async () => {
		const oldSealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		const lookups = await oldSealer.recipientLookups('invitee@example.com');
		expect(lookups.active).toMatch(/^[0-9a-f]{64}$/);
		expect(lookups.previous).toBeUndefined();
		expect((await oldSealer.recipientLookups('invitee@example.com')).active).toBe(lookups.active);
		expect((await oldSealer.recipientLookups('other@example.com')).active).not.toBe(lookups.active);
		// Another key cannot reproduce it, and it never equals a request fingerprint.
		expect(
			(
				await new AesGcmInstanceInvitationDeliveryPayloadSealer(key(3)).recipientLookups(
					'invitee@example.com'
				)
			).active
		).not.toBe(lookups.active);
		const fingerprints = await oldSealer.fingerprintRequest({
			email: 'invitee@example.com',
			role: 'member',
			locale: 'ja'
		});
		expect(fingerprints.active).not.toBe(lookups.active);

		const rotated = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(2), key(1));
		const rotatedLookups = await rotated.recipientLookups('invitee@example.com');
		expect(rotatedLookups.active).not.toBe(lookups.active);
		expect(rotatedLookups.previous).toBe(lookups.active);
	});

	it('rejects a recipient lookup for an unnormalized email', async () => {
		const sealer = new AesGcmInstanceInvitationDeliveryPayloadSealer(key(1));
		await expect(sealer.recipientLookups('Invitee@Example.com')).rejects.toThrow();
	});
});

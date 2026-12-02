import { RecipientSignerChangeApplication } from '$lib/application/signing/recipient-signer-change';
import type { RecipientSignerChangeStore } from '$lib/ports/recipient-signer-change-store';
import { issueRecipientCapability } from '$lib/security/recipient-capability';
import { newUuidV7 } from '$lib/ids/uuid-v7';

/** Shared by the D1 and PostgreSQL specs so both prove the same behavior. */
export const ENVELOPE_ID: string = '01900000-0000-7000-8000-000000000001';
export const RECIPIENT_ID: string = '01900000-0000-7000-8000-000000000002';
export const OTHER_RECIPIENT_ID: string = '01900000-0000-7000-8000-000000000003';
export const OUTBOX_ID: string = '01900000-0000-7000-8000-000000000010';
export const AUDIT_ID: string = '01900000-0000-7000-8000-000000000020';
export const COMMIT_SHA: string = 'c'.repeat(40);
export const AUDIT_HASH: string = 'a'.repeat(64);
export const SENT_AT: string = '2026-11-01T00:00:00.000Z';
export const EXPIRES_AT: string = '2026-11-15T00:00:00.000Z';
export const NOW: Date = new Date('2026-11-02T00:00:00.000Z');

export interface SeedOptions {
	role?: string;
	status?: string;
	allowed?: boolean;
	outboxStatus?: 'pending' | 'processing' | 'delivered';
	envelopeStatus?: string;
	expiresAt?: string;
}

export interface Seeded {
	token: string;
	tokenHash: string;
	options: Required<SeedOptions>;
}

export async function seedValues(options: SeedOptions = {}): Promise<Seeded> {
	const capability = await issueRecipientCapability();
	return {
		...capability,
		options: {
			role: 'signer',
			status: 'pending',
			allowed: true,
			outboxStatus: 'delivered',
			envelopeStatus: 'sent',
			expiresAt: EXPIRES_AT,
			...options
		}
	};
}

/** Records every minted token, so a test can act as the new signer. */
export function signerChangeApplication(store: RecipientSignerChangeStore): {
	application: RecipientSignerChangeApplication;
	tokens: string[];
} {
	const tokens: string[] = [];
	return {
		tokens,
		application: new RecipientSignerChangeApplication(
			store,
			{
				seal: async (token) => {
					tokens.push(token);
					return {
						sealedCapability: `sealed-${tokens.length}`,
						sealingKeyId: 'key-1',
						sealedCapabilitySha256: 'd'.repeat(64)
					};
				}
			},
			() => NOW,
			newUuidV7
		)
	};
}

export function changeInput(token: string, overrides: Record<string, string> = {}) {
	return {
		token,
		expectedEnvelopeId: ENVELOPE_ID,
		expectedRecipientId: RECIPIENT_ID,
		idempotencyKey: 'change-1',
		name: ' President ',
		email: 'President@Example.test',
		...overrides
	};
}

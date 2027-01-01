import { expect, it } from 'vitest';
import {
	INVITATION_CLAIM_LEASE_MS,
	INVITATION_RETRY_BASE_DELAY_MS,
	INVITATION_RETRY_MAX_DELAY_MS,
	InvitationDeliveryService,
	MAX_INVITATION_DELIVERY_ATTEMPTS,
	type InvitationDeliveryBatchResult
} from '$lib/application/delivery/delivery-service';
import { EnvelopeVoidApplication } from '$lib/application/envelopes/void';
import { RecipientAccessService } from '$lib/application/signing/recipient-access';
import { RecipientApprovedApplication } from '$lib/application/signing/recipient-approved';
import { RecipientCapabilityReissueApplication } from '$lib/application/signing/recipient-capability-reissue';
import { RecipientDeclinedApplication } from '$lib/application/signing/recipient-declined';
import { RecipientSignerChangeApplication } from '$lib/application/signing/recipient-signer-change';
import { RecipientViewedApplication } from '$lib/application/signing/recipient-viewed';
import { hashAuditEventV3 } from '$lib/domain/audit';
import { newUuidV7 } from '$lib/ids/uuid-v7';
import type {
	ClaimedInvitationDelivery,
	DeliveryOutboxStore,
	ReadClaimedInvitationCommand
} from '$lib/ports/delivery-outbox-store';
import type { EnvelopeVoidStore } from '$lib/ports/envelope-void-store';
import { MailDeliveryError, type MailMessage, type MailSendReceipt } from '$lib/ports/mail-sender';
import type { RecipientAccessStore } from '$lib/ports/recipient-access-store';
import type { RecipientApproveStore } from '$lib/ports/recipient-approve-store';
import type { RecipientCapabilityReissueStore } from '$lib/ports/recipient-capability-reissue-store';
import type { RecipientDeclineStore } from '$lib/ports/recipient-decline-store';
import type { RecipientSignerChangeStore } from '$lib/ports/recipient-signer-change-store';
import type { RecipientViewStore } from '$lib/ports/recipient-view-store';
import {
	AesGcmRecipientCapabilitySealer,
	type CapabilitySealContext,
	type SealedRecipientCapability
} from '$lib/security/delivery-capability';
import { issueRecipientCapability } from '$lib/security/recipient-capability';

const ENVELOPE_ID: string = '01900000-0000-7000-8000-000000000001';
const FIRST_ID: string = '01900000-0000-7000-8000-000000000002';
const SECOND_ID: string = '01900000-0000-7000-8000-000000000003';
const COMMIT_SHA: string = 'c'.repeat(40);
const SENT_AT: string = '2026-11-01T00:00:00.000Z';
const HOUR_MS: number = 60 * 60 * 1000;
const DAY_MS: number = 24 * HOUR_MS;
const SEALING_KEY: string = btoa('k'.repeat(32));

/** One migrated, empty database behind the real stores of one dialect. */
export interface ViewedReissueDatabase {
	stores: {
		access: RecipientAccessStore;
		approve: RecipientApproveStore;
		decline: RecipientDeclineStore;
		outbox: DeliveryOutboxStore;
		reissue: RecipientCapabilityReissueStore;
		signerChange: RecipientSignerChangeStore;
		view: RecipientViewStore;
		void: EnvelopeVoidStore;
	};
	execute(statement: string): Promise<void>;
	query(statement: string): Promise<readonly Record<string, unknown>[]>;
}

interface SeedRecipient {
	id: string;
	email: string;
	role: 'signer' | 'approver' | 'viewer';
	routingOrder: number;
}

interface OutboxRow {
	recipientId: string;
	status: string;
	retryable: boolean;
	sealed: boolean;
	attempts: number;
	lastError: string | null;
}

type MailMode = 'accept' | 'reject' | 'accept_then_lose_response';

const SIGNER: SeedRecipient = {
	id: FIRST_ID,
	email: 'first@example.test',
	role: 'signer',
	routingOrder: 1
};
const APPROVER: SeedRecipient = { ...SIGNER, role: 'approver' };
const SECOND_SIGNER: SeedRecipient = {
	id: SECOND_ID,
	email: 'second@example.test',
	role: 'signer',
	routingOrder: 2
};

/** Drives one sent envelope through the real commands and the real delivery service. */
class Scenario {
	readonly mails: MailMessage[] = [];
	mailMode: MailMode = 'accept';
	/** Runs once, after the claim and before the pre-send read. */
	afterClaim: (() => Promise<void>) | null = null;
	#now: number = Date.parse(SENT_AT);
	/** Newest link per recipient, including one whose mail has not left yet. */
	readonly #links = new Map<string, string>();
	readonly #sealer = new AesGcmRecipientCapabilitySealer(SEALING_KEY);
	readonly #recordingSealer = {
		seal: async (
			token: string,
			context: CapabilitySealContext
		): Promise<SealedRecipientCapability> => {
			this.#links.set(context.recipientId, token);
			return await this.#sealer.seal(token, context);
		}
	};

	constructor(readonly database: ViewedReissueDatabase) {}

	readonly clock = (): Date => new Date(this.#now);

	advance(milliseconds: number): void {
		this.#now += milliseconds;
	}

	link(recipientId: string): string {
		const token: string | undefined = this.#links.get(recipientId);
		if (token === undefined) throw new Error('No link was issued for this recipient');
		return token;
	}

	async send(recipients: readonly SeedRecipient[]): Promise<void> {
		const { database } = this;
		await database.execute(`INSERT INTO envelope (id, created_by_user_id, title, status,
			repository_generation, repository_head, repository_archive_key, repository_archive_sha256,
			sent_commit_sha, field_generation, created_at, updated_at)
			VALUES ('${ENVELOPE_ID}', 'user-1', 'Agreement', 'sent', 1, '${COMMIT_SHA}',
			'archive', '${'e'.repeat(64)}', '${COMMIT_SHA}', 1, '${SENT_AT}', '${SENT_AT}')`);
		await database.execute(`INSERT INTO draft_revision_command (envelope_id, actor_type, actor_id,
			idempotency_key, request_hash, expected_generation, resulting_generation, commit_sha,
			archive_key, archive_sha256, updated_at, audit_event_id, audit_sequence,
			previous_audit_hash, audit_event_hash, audit_payload_json)
			VALUES ('${ENVELOPE_ID}', 'user', 'user-1', 'revision-1', 'request', 0, 1, '${COMMIT_SHA}',
			'archive', '${'e'.repeat(64)}', '${SENT_AT}', 'revision-event', 2, 'previous', 'event',
			'{}')`);
		const firstOrder: number = Math.min(...recipients.map((item) => item.routingOrder));
		for (const recipient of recipients) {
			const released: boolean = recipient.routingOrder === firstOrder;
			const expiresAt: string = released
				? `'${new Date(this.#now + 14 * DAY_MS).toISOString()}'`
				: 'NULL';
			const { token, tokenHash } = await issueRecipientCapability();
			const deliveryId: string = newUuidV7();
			const sealed: SealedRecipientCapability = await this.#recordingSealer.seal(token, {
				envelopeId: ENVELOPE_ID,
				recipientId: recipient.id,
				deliveryId
			});
			await database.execute(`INSERT INTO recipient (id, envelope_id, role, routing_order, name,
				email, locale, status, capability_hash, capability_expires_at, created_at, updated_at,
				signer_change_allowed)
				VALUES ('${recipient.id}', '${ENVELOPE_ID}', '${recipient.role}',
				${recipient.routingOrder}, 'Recipient', '${recipient.email}', 'ja', 'pending',
				'${tokenHash}', ${expiresAt}, '${SENT_AT}', '${SENT_AT}', ${recipient.role === 'signer'})`);
			await database.execute(`INSERT INTO delivery_outbox (id, envelope_id, recipient_id, kind,
				status, capability_hash, reserved_capability_expires_at, sealed_capability,
				sealing_key_id, sealed_capability_sha256, available_at, attempts, created_at, updated_at)
				VALUES ('${deliveryId}', '${ENVELOPE_ID}', '${recipient.id}', 'recipient_invitation',
				'${released ? 'pending' : 'blocked'}', '${tokenHash}', ${expiresAt},
				'${sealed.sealedCapability}', '${sealed.sealingKeyId}',
				'${sealed.sealedCapabilitySha256}', ${released ? `'${SENT_AT}'` : 'NULL'}, 0,
				'${SENT_AT}', '${SENT_AT}')`);
			await database.execute(`INSERT INTO recipient_capability_issuance (envelope_id, recipient_id,
				capability_hash, predecessor_capability_hash, issued_at)
				VALUES ('${ENVELOPE_ID}', '${recipient.id}', '${tokenHash}', NULL, '${SENT_AT}')`);
		}
		const payload = { sentCommitSha: COMMIT_SHA };
		const eventHash: string = await hashAuditEventV3(
			{
				sequence: 1,
				eventType: 'envelope.sent',
				actorType: 'user',
				actorId: 'user-1',
				occurredAt: SENT_AT,
				payload,
				previousHash: null
			},
			{ envelopeId: ENVELOPE_ID }
		);
		await database.execute(`INSERT INTO audit_event (id, envelope_id, sequence, event_type,
			actor_type, actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version)
			VALUES ('${newUuidV7()}', '${ENVELOPE_ID}', 1, 'envelope.sent', 'user', 'user-1',
			'${JSON.stringify(payload)}', NULL, '${eventHash}', '${SENT_AT}', 3)`);
	}

	async drain(): Promise<InvitationDeliveryBatchResult> {
		const { outbox } = this.database.stores;
		const store: DeliveryOutboxStore = {
			claimPendingInvitations: (command) => outbox.claimPendingInvitations(command),
			readClaimedInvitation: async (
				command: ReadClaimedInvitationCommand
			): Promise<ClaimedInvitationDelivery | null> => {
				const interleave = this.afterClaim;
				this.afterClaim = null;
				await interleave?.();
				return await outbox.readClaimedInvitation(command);
			},
			completeInvitationDelivery: (command) => outbox.completeInvitationDelivery(command),
			failInvitationDelivery: (command) => outbox.failInvitationDelivery(command),
			findStaleSealedCapabilities: (command) => outbox.findStaleSealedCapabilities(command),
			resealCapability: (command) => outbox.resealCapability(command)
		};
		return await new InvitationDeliveryService(
			store,
			this.#sealer,
			{ send: async (message: MailMessage): Promise<MailSendReceipt> => this.#accept(message) },
			'https://sign.example.test',
			{ fromEmail: 'noreply@example.test', fromName: 'SignKit' },
			this.clock
		).deliverPendingInvitations();
	}

	#accept(message: MailMessage): MailSendReceipt {
		if (this.mailMode !== 'reject') this.mails.push(message);
		if (this.mailMode !== 'accept') throw new MailDeliveryError('mail_unavailable', true);
		return { outcome: 'accepted', providerMessageId: `provider-${this.mails.length}` };
	}

	/** Leaves a claimed row behind, as a worker that stopped mid-delivery does. */
	async claimAndCrash(): Promise<number> {
		const now: Date = this.clock();
		const claimed = await this.database.stores.outbox.claimPendingInvitations({
			claimToken: `claim-${newUuidV7()}`,
			claimedAt: now.toISOString(),
			staleBefore: new Date(now.valueOf() - INVITATION_CLAIM_LEASE_MS).toISOString(),
			limit: 25
		});
		return claimed.length;
	}

	#identified(recipientId: string, token: string, idempotencyKey: string) {
		return {
			token,
			expectedEnvelopeId: ENVELOPE_ID,
			expectedRecipientId: recipientId,
			idempotencyKey
		};
	}

	async open(recipientId: string, token: string = this.link(recipientId)): Promise<string> {
		const { access, view } = this.database.stores;
		const result = await new RecipientViewedApplication(
			new RecipientAccessService(access),
			view,
			this.clock
		).view(this.#identified(recipientId, token, newUuidV7()));
		return result.outcome;
	}

	async reissue(recipientId: string, idempotencyKey: string = newUuidV7()): Promise<string> {
		const result = await new RecipientCapabilityReissueApplication(
			this.database.stores.reissue,
			this.#recordingSealer,
			this.clock
		).reissue(
			{ id: 'user-1', createdByUserId: 'user-1' },
			{ envelopeId: ENVELOPE_ID, recipientId, idempotencyKey }
		);
		return result.outcome === 'not_eligible' ? result.reason : result.outcome;
	}

	async approve(recipientId: string): Promise<string> {
		const result = await new RecipientApprovedApplication(
			this.database.stores.approve,
			this.clock
		).approve(this.#identified(recipientId, this.link(recipientId), newUuidV7()));
		return result.outcome;
	}

	async decline(recipientId: string): Promise<string> {
		const result = await new RecipientDeclinedApplication(
			this.database.stores.decline,
			this.clock
		).decline(this.#identified(recipientId, this.link(recipientId), newUuidV7()));
		return result.outcome;
	}

	async voidEnvelope(expectedStatus: 'sent' | 'in_progress'): Promise<string> {
		const result = await new EnvelopeVoidApplication(
			this.database.stores.void,
			this.clock
		).voidEnvelope({ id: 'user-1', createdByUserId: 'user-1' }, ENVELOPE_ID, {
			idempotencyKey: newUuidV7(),
			expectedStatus,
			expectedGeneration: 1
		});
		return result.outcome;
	}

	async changeSigner(recipientId: string, email: string): Promise<string> {
		const result = await new RecipientSignerChangeApplication(
			this.database.stores.signerChange,
			this.#recordingSealer,
			this.clock
		).change({
			...this.#identified(recipientId, this.link(recipientId), newUuidV7()),
			name: 'New signer',
			email
		});
		return result.outcome;
	}

	/** Oldest first. */
	async outbox(): Promise<readonly OutboxRow[]> {
		const rows = await this.database.query(
			`SELECT recipient_id, status, retryable, sealed_capability, attempts, last_error
			 FROM delivery_outbox ORDER BY created_at, id`
		);
		return rows.map((row): OutboxRow => ({
			recipientId: String(row.recipient_id),
			status: String(row.status),
			retryable: Boolean(row.retryable),
			sealed: row.sealed_capability !== null,
			attempts: Number(row.attempts),
			lastError: row.last_error as string | null
		}));
	}

	async recipientStatus(recipientId: string): Promise<unknown> {
		const [row] = await this.database.query(
			`SELECT status FROM recipient WHERE id = '${recipientId}'`
		);
		return row.status;
	}

	/** Recipient address and link of each mail since the last call. */
	takeMails(): readonly { to: string; token: string }[] {
		return this.mails.splice(0).map((mail) => ({
			to: mail.to,
			token: /\/s\/(skr1_[A-Za-z0-9_-]+)/.exec(mail.text)?.[1] ?? ''
		}));
	}

	/** Sent, delivered, and opened: the state a sender reissues from. */
	async sendAndOpen(recipient: SeedRecipient, later: readonly SeedRecipient[] = []): Promise<void> {
		await this.send([recipient, ...later]);
		expect(await this.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(this.takeMails()).toEqual([{ to: recipient.email, token: this.link(recipient.id) }]);
		this.advance(HOUR_MS);
		expect(await this.open(recipient.id)).toBe('published');
		this.advance(HOUR_MS);
	}
}

const REFUSED_ROW = {
	status: 'failed',
	retryable: false,
	sealed: false,
	lastError: 'delivery_not_eligible'
} as const;

/** Registers the same delivery contract against one dialect. */
export function itDeliversReissuedLinksToOpenedRecipients(
	openDatabase: () => Promise<ViewedReissueDatabase>
): void {
	async function scenario(): Promise<Scenario> {
		return new Scenario(await openDatabase());
	}

	it('mails the replacement link to a recipient who already opened the request', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		const oldLink: string = world.link(FIRST_ID);

		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.recipientStatus(FIRST_ID)).toBe('viewed');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		const newLink: string = world.link(FIRST_ID);
		expect(newLink).not.toBe(oldLink);
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: newLink }]);
		expect((await world.outbox())[1]).toMatchObject({ status: 'delivered', sealed: false });

		expect(await world.open(FIRST_ID, oldLink)).toBe('not_found');
		expect(await world.open(FIRST_ID, newLink)).toBe('continued');
		world.advance(DAY_MS);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
	});

	it('mails only the newest link when the request is reissued again', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.advance(1000);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
		expect((await world.outbox())[1]).toMatchObject({
			status: 'failed',
			retryable: false,
			sealed: false,
			lastError: 'capability_superseded'
		});

		world.advance(HOUR_MS);
		expect(await world.open(FIRST_ID)).toBe('continued');
		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
	});

	it('mails once for a replayed reissue', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID, 'reissue-1')).toBe('published');
		expect(await world.reissue(FIRST_ID, 'reissue-1')).toBe('replayed');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(await world.reissue(FIRST_ID, 'reissue-1')).toBe('replayed');
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toHaveLength(1);
		expect(await world.outbox()).toHaveLength(2);
	});

	it('does not resend an invitation that was still retrying when it was opened', async () => {
		const world = await scenario();
		await world.send([SIGNER]);
		world.mailMode = 'accept_then_lose_response';
		expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		expect(world.takeMails()).toHaveLength(1);
		expect(await world.open(FIRST_ID)).toBe('published');

		world.mailMode = 'accept';
		world.advance(HOUR_MS);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
		expect((await world.outbox())[0]).toMatchObject(REFUSED_ROW);

		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
	});

	it('does not resend a reissued link that the recipient first opened the request with', async () => {
		const world = await scenario();
		await world.send([SIGNER]);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.mailMode = 'accept_then_lose_response';
		expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
		expect(await world.open(FIRST_ID)).toBe('published');

		world.mailMode = 'accept';
		world.advance(HOUR_MS);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
		expect((await world.outbox())[1]).toMatchObject(REFUSED_ROW);
	});

	it('retries the replacement mail with backoff and stops at the attempt limit', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.mailMode = 'reject';
		expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		world.advance(INVITATION_RETRY_BASE_DELAY_MS - 1);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		for (let attempt: number = 2; attempt < MAX_INVITATION_DELIVERY_ATTEMPTS; attempt += 1) {
			world.advance(INVITATION_RETRY_MAX_DELAY_MS);
			expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		}
		expect((await world.outbox())[1]).toMatchObject({ retryable: true, sealed: true });
		world.advance(INVITATION_RETRY_MAX_DELAY_MS);
		expect(await world.drain()).toMatchObject({ claimed: 1, permanentlyFailed: 1 });
		expect((await world.outbox())[1]).toMatchObject({
			status: 'failed',
			retryable: false,
			sealed: false,
			attempts: MAX_INVITATION_DELIVERY_ATTEMPTS,
			lastError: 'delivery_attempts_exhausted'
		});

		world.mailMode = 'accept';
		world.advance(DAY_MS);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
	});

	it('delivers a replacement mail whose retry succeeds or whose worker stopped', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.mailMode = 'reject';
		expect(await world.drain()).toMatchObject({ retryableFailed: 1 });
		world.advance(INVITATION_RETRY_BASE_DELAY_MS);
		expect(await world.claimAndCrash()).toBe(1);
		world.mailMode = 'accept';
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect((await world.outbox())[1]).toMatchObject({ status: 'processing', sealed: true });
		world.advance(INVITATION_CLAIM_LEASE_MS + 1);
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
	});

	it.each([
		['approved', APPROVER, (world: Scenario) => world.approve(FIRST_ID)],
		['declined', SIGNER, (world: Scenario) => world.decline(FIRST_ID)],
		['voided', SIGNER, (world: Scenario) => world.voidEnvelope('in_progress')]
	] as const)(
		'mails nothing once the reissued request is %s before the drain',
		async (_name, recipient, finish) => {
			const world = await scenario();
			await world.sendAndOpen(recipient);
			expect(await world.reissue(FIRST_ID)).toBe('published');
			expect(await finish(world)).toBe('published');
			expect(await world.drain()).toMatchObject({ claimed: 0 });
			expect(world.takeMails()).toEqual([]);
			expect((await world.outbox())[1]).toMatchObject({ retryable: false, sealed: false });
		}
	);

	it.each([
		['a signed recipient', `UPDATE recipient SET status = 'completed'`],
		['a declined recipient', `UPDATE recipient SET status = 'declined'`],
		['a revoked link', `UPDATE recipient SET capability_revoked_at = '${SENT_AT}'`],
		['a role that never signs', `UPDATE recipient SET role = 'cc', signer_change_allowed = FALSE`],
		['a completed envelope', `UPDATE envelope SET status = 'completed'`],
		['a declined envelope', `UPDATE envelope SET status = 'declined'`],
		['a voided envelope', `UPDATE envelope SET status = 'voided'`],
		['an expired envelope', `UPDATE envelope SET status = 'expired'`]
	])('scrubs a reissued row that is left behind on %s', async (_name, statement) => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		await world.database.execute(statement);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
		expect((await world.outbox())[1]).toMatchObject(REFUSED_ROW);
	});

	it('mails nothing after the replacement link expires', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.advance(14 * DAY_MS);
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
		expect((await world.outbox())[1]).toMatchObject(REFUSED_ROW);
	});

	it('replaces an expired link of a recipient who already opened the request', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		world.advance(14 * DAY_MS);
		expect(await world.open(FIRST_ID)).toBe('not_found');
		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
		expect(await world.open(FIRST_ID)).toBe('continued');
	});

	it.each([
		[
			'signed',
			`UPDATE recipient SET status = 'completed'`,
			{ errorCode: 'recipient_not_active', outcome: 'integrity_failed' }
		],
		[
			'declined',
			`UPDATE recipient SET status = 'declined'`,
			{ errorCode: 'recipient_not_active', outcome: 'integrity_failed' }
		],
		[
			'voided',
			`UPDATE envelope SET status = 'voided'`,
			{ errorCode: 'envelope_not_active', outcome: 'integrity_failed' }
		],
		[
			'revoked',
			`UPDATE recipient SET capability_revoked_at = '${SENT_AT}'`,
			{ errorCode: 'capability_revoked', outcome: 'integrity_failed' }
		]
	])(
		'mails nothing when the request is %s between the claim and the send',
		async (_name, statement, outcome) => {
			const world = await scenario();
			await world.sendAndOpen(SIGNER);
			expect(await world.reissue(FIRST_ID)).toBe('published');
			world.afterClaim = (): Promise<void> => world.database.execute(statement);
			const result: InvitationDeliveryBatchResult = await world.drain();
			expect(result).toMatchObject({ claimed: 1, delivered: 0, integrityFailed: 1 });
			expect(result.outcomes[0]).toMatchObject(outcome);
			expect(world.takeMails()).toEqual([]);
			expect((await world.outbox())[1]).toMatchObject({ retryable: false, sealed: false });
		}
	);

	it('mails nothing when an invitation is opened between the claim and its retry', async () => {
		const world = await scenario();
		await world.send([SIGNER]);
		world.mailMode = 'accept_then_lose_response';
		expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		world.takeMails();
		world.mailMode = 'accept';
		world.advance(HOUR_MS);
		world.afterClaim = async (): Promise<void> => {
			expect(await world.open(FIRST_ID)).toBe('published');
		};
		const result: InvitationDeliveryBatchResult = await world.drain();
		expect(result).toMatchObject({ claimed: 1, delivered: 0, integrityFailed: 1 });
		expect(result.outcomes[0]).toMatchObject({ errorCode: 'recipient_not_active' });
		expect(world.takeMails()).toEqual([]);
	});

	it('holds back the commands that would outdate a replacement mail already being sent', async () => {
		const world = await scenario();
		await world.sendAndOpen(APPROVER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		const link: string = world.link(FIRST_ID);
		const outcomes: string[] = [];
		world.afterClaim = async (): Promise<void> => {
			outcomes.push(
				await world.reissue(FIRST_ID),
				await world.approve(FIRST_ID),
				await world.decline(FIRST_ID),
				await world.voidEnvelope('in_progress')
			);
		};
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(outcomes).toEqual(Array(4).fill('delivery_in_flight'));
		expect(world.takeMails()).toEqual([{ to: APPROVER.email, token: link }]);
		expect(await world.approve(FIRST_ID)).toBe('published');
	});

	it('keeps the signing order: only the recipient whose turn it is gets mail', async () => {
		const world = await scenario();
		await world.sendAndOpen(APPROVER, [SECOND_SIGNER]);
		expect(await world.reissue(SECOND_ID)).toBe('not_released');
		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: APPROVER.email, token: world.link(FIRST_ID) }]);
		expect((await world.outbox()).filter((row) => row.recipientId === SECOND_ID)).toMatchObject([
			{ status: 'blocked', retryable: true, sealed: true, attempts: 0 }
		]);

		expect(await world.approve(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SECOND_SIGNER.email, token: world.link(SECOND_ID) }]);
		world.advance(HOUR_MS);
		expect(await world.open(SECOND_ID)).toBe('published');
		expect(await world.reissue(FIRST_ID)).toBe('recipient_terminal');
		expect(await world.reissue(SECOND_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SECOND_SIGNER.email, token: world.link(SECOND_ID) }]);
	});

	it('leaves other recipients in the same group alone', async () => {
		const world = await scenario();
		const peer: SeedRecipient = { ...SECOND_SIGNER, routingOrder: 1 };
		await world.send([SIGNER, peer]);
		world.mailMode = 'accept_then_lose_response';
		expect(await world.drain()).toMatchObject({ claimed: 2, retryableFailed: 2 });
		world.takeMails();
		expect(await world.open(FIRST_ID)).toBe('published');
		expect(await world.open(SECOND_ID)).toBe('published');
		expect(await world.reissue(FIRST_ID)).toBe('published');
		world.mailMode = 'accept';
		world.advance(HOUR_MS);
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
	});

	it('mails the current signer after a signer change', async () => {
		const world = await scenario();
		await world.send([SIGNER]);
		await world.drain();
		world.takeMails();
		world.advance(HOUR_MS);
		expect(await world.changeSigner(FIRST_ID, 'new@example.test')).toBe('published');
		world.mailMode = 'accept_then_lose_response';
		expect(await world.drain()).toMatchObject({ claimed: 1, retryableFailed: 1 });
		expect(world.takeMails()).toEqual([{ to: 'new@example.test', token: world.link(FIRST_ID) }]);
		world.advance(HOUR_MS);
		expect(await world.open(FIRST_ID)).toBe('published');
		expect(await world.changeSigner(FIRST_ID, 'other@example.test')).toBe('already_opened');

		world.mailMode = 'accept';
		expect(await world.drain()).toMatchObject({ claimed: 0 });
		expect(world.takeMails()).toEqual([]);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: 'new@example.test', token: world.link(FIRST_ID) }]);
	});

	it('never revives a reissued row that an earlier version already gave up on', async () => {
		const world = await scenario();
		await world.sendAndOpen(SIGNER);
		expect(await world.reissue(FIRST_ID)).toBe('published');
		// What the drain of an earlier version left behind for an opened recipient.
		await world.database.execute(`UPDATE delivery_outbox
			SET status = 'failed', retryable = FALSE, sealed_capability = NULL,
				last_error = 'delivery_not_eligible'
			WHERE status = 'pending'`);
		for (const wait of [0, HOUR_MS, DAY_MS]) {
			world.advance(wait);
			expect(await world.drain()).toMatchObject({ claimed: 0 });
		}
		expect(world.takeMails()).toEqual([]);
		expect((await world.outbox())[1]).toMatchObject({ ...REFUSED_ROW, attempts: 0 });

		expect(await world.reissue(FIRST_ID)).toBe('published');
		expect(await world.drain()).toMatchObject({ claimed: 1, delivered: 1 });
		expect(world.takeMails()).toEqual([{ to: SIGNER.email, token: world.link(FIRST_ID) }]);
	});
}

import type { SentAuditDocument } from '$lib/application/documents/sent-document-pdf';
import { sha256TextHex } from '$lib/domain/audit';
import type { Recipient } from '$lib/domain/envelope';
import { normalizeRecipientEmail, normalizeRecipientName } from '$lib/domain/recipient-identity';

export interface IssueCanonicalRecipient {
	email: string;
	name: string;
	role: 'cc';
	locale: 'en' | 'ja';
	routingOrder: 1;
}

export interface IssueRecipientInput {
	email: string;
	name: string;
	role: 'cc';
	locale: 'en' | 'ja';
}

export interface IssueRequestFingerprintInput {
	expectedGeneration: number;
	recipients: readonly IssueCanonicalRecipient[];
}

export interface IssueAuditRecipientDeclaration {
	id: string;
	role: 'cc';
	routingOrder: 1;
}

export interface IssueAuditPayload {
	commitSha: string;
	generation: number;
	recipients: readonly IssueAuditRecipientDeclaration[];
	documentSetHash: string;
	documentCount: number;
	documents: readonly SentAuditDocument[];
}

export interface IssueCompletedAuditPayload {
	completedAt: string;
	issueAuditEventId: string;
	sentCommitSha: string;
}

export function canonicalizeIssueRecipients(
	recipients: readonly IssueRecipientInput[]
): readonly IssueCanonicalRecipient[] {
	return recipients
		.map((recipient: IssueRecipientInput): IssueCanonicalRecipient => ({
			email: normalizeRecipientEmail(recipient.email),
			name: normalizeRecipientName(recipient.name),
			role: 'cc',
			locale: recipient.locale,
			routingOrder: 1
		}))
		.sort((left: IssueCanonicalRecipient, right: IssueCanonicalRecipient): number =>
			left.email.localeCompare(right.email)
		);
}

export async function fingerprintIssueRequest(
	input: IssueRequestFingerprintInput
): Promise<string> {
	return sha256TextHex(
		JSON.stringify({
			expectedGeneration: input.expectedGeneration,
			recipients: input.recipients.map((recipient: IssueCanonicalRecipient) => ({
				email: recipient.email,
				name: recipient.name,
				role: recipient.role,
				locale: recipient.locale,
				routingOrder: recipient.routingOrder
			}))
		})
	);
}

export function issueAuditPayloadJson(payload: IssueAuditPayload): string {
	return JSON.stringify({
		commitSha: payload.commitSha,
		generation: payload.generation,
		recipients: payload.recipients.map((recipient: IssueAuditRecipientDeclaration) => ({
			id: recipient.id,
			role: recipient.role,
			routingOrder: recipient.routingOrder
		})),
		documentSetHash: payload.documentSetHash,
		documentCount: payload.documentCount,
		documents: payload.documents
	});
}

export function issueCompletedAuditPayloadJson(payload: IssueCompletedAuditPayload): string {
	return JSON.stringify({
		completedAt: payload.completedAt,
		issueAuditEventId: payload.issueAuditEventId,
		sentCommitSha: payload.sentCommitSha
	});
}

export async function validStoredIssueReceipt(
	row: {
		envelopeId: string;
		expectedGeneration: number;
		commitSha: string;
		documentSetHash: string;
		documentCount: number;
		sentDocumentsJson: string;
		requestHash: string;
		issuedAt: string;
		issueAuditEventId: string;
		issueAuditPayloadJson: string;
		completedAuditPayloadJson: string;
	},
	recipients: readonly Recipient[]
): Promise<boolean> {
	if (recipients.some((recipient: Recipient): boolean => recipient.envelopeId !== row.envelopeId)) {
		return false;
	}
	if (
		recipients.some(
			(recipient: Recipient): boolean =>
				recipient.role !== 'cc' || recipient.routingOrder !== 1 || recipient.status !== 'pending'
		)
	) {
		return false;
	}
	const canonicalRecipients: readonly IssueCanonicalRecipient[] = canonicalizeIssueRecipients(
		recipients.map((recipient: Recipient) => ({
			email: recipient.email,
			name: recipient.name,
			role: 'cc',
			locale: recipient.locale
		}))
	);
	const expectedFingerprint: string = await fingerprintIssueRequest({
		expectedGeneration: row.expectedGeneration,
		recipients: canonicalRecipients
	});
	if (row.requestHash !== expectedFingerprint) return false;

	let documents: unknown;
	try {
		documents = JSON.parse(row.sentDocumentsJson);
	} catch {
		return false;
	}
	if (!Array.isArray(documents) || documents.length !== row.documentCount) return false;

	const expectedIssuePayload: string = issueAuditPayloadJson({
		commitSha: row.commitSha,
		generation: row.expectedGeneration,
		recipients: recipients.map((recipient: Recipient): IssueAuditRecipientDeclaration => ({
			id: recipient.id,
			role: 'cc',
			routingOrder: 1
		})),
		documentSetHash: row.documentSetHash,
		documentCount: row.documentCount,
		documents: documents as SentAuditDocument[]
	});
	if (row.issueAuditPayloadJson !== expectedIssuePayload) return false;

	const expectedCompletedPayload: string = issueCompletedAuditPayloadJson({
		completedAt: row.issuedAt,
		issueAuditEventId: row.issueAuditEventId,
		sentCommitSha: row.commitSha
	});
	return row.completedAuditPayloadJson === expectedCompletedPayload;
}

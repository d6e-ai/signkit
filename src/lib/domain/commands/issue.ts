import type { SentAuditDocument } from '$lib/application/documents/sent-document-pdf';
import { sha256TextHex } from '$lib/domain/audit';
import type { Recipient } from '$lib/domain/envelope';
import { isUuidV7 } from '$lib/ids/uuid-v7';
import {
	isValidRecipientEmail,
	isValidRecipientName,
	normalizeRecipientEmail,
	normalizeRecipientName
} from '$lib/domain/recipient-identity';

const SHA256_PATTERN: RegExp = /^[0-9a-f]{64}$/;
const MAX_SENT_DOCUMENTS: number = 20;
const MAX_SENT_PDF_BYTES: number = 24 * 1024 * 1024;
const MAX_SENT_PDF_PAGES: number = 400;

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

/** Deterministic code-point sort (independent of runtime ICU locale). */
function compareCodePoints(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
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
			compareCodePoints(left.email, right.email)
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

export function parseSentAuditDocuments(
	raw: string,
	expectedCount: number
): readonly SentAuditDocument[] | null {
	if (
		!Number.isSafeInteger(expectedCount) ||
		expectedCount < 1 ||
		expectedCount > MAX_SENT_DOCUMENTS
	) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length !== expectedCount) return null;
	const seenIds: Set<string> = new Set();
	const documents: SentAuditDocument[] = [];
	for (const entry of parsed) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
		const keys: string[] = Object.keys(entry);
		if (keys.length !== 4) return null;
		const record = entry as Record<string, unknown>;
		if (
			typeof record.id !== 'string' ||
			!isUuidV7(record.id) ||
			seenIds.has(record.id) ||
			typeof record.sha256 !== 'string' ||
			!SHA256_PATTERN.test(record.sha256) ||
			typeof record.byteSize !== 'number' ||
			!Number.isSafeInteger(record.byteSize) ||
			record.byteSize < 1 ||
			record.byteSize > MAX_SENT_PDF_BYTES ||
			typeof record.pageCount !== 'number' ||
			!Number.isSafeInteger(record.pageCount) ||
			record.pageCount < 1 ||
			record.pageCount > MAX_SENT_PDF_PAGES
		) {
			return null;
		}
		seenIds.add(record.id);
		documents.push({
			id: record.id,
			sha256: record.sha256,
			byteSize: record.byteSize,
			pageCount: record.pageCount
		});
	}
	return documents;
}

export function parseStoredIssueRecipients(
	raw: string,
	expectedCount: number
): readonly Recipient[] | null {
	if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || expectedCount > 50) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length !== expectedCount) return null;
	const recipients: Recipient[] = [];
	for (const item of parsed) {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
		if (Object.keys(item).length !== 8) return null;
		const candidate = item as Record<string, unknown>;
		if (
			typeof candidate.id !== 'string' ||
			typeof candidate.envelopeId !== 'string' ||
			typeof candidate.email !== 'string' ||
			typeof candidate.name !== 'string' ||
			candidate.role !== 'cc' ||
			(candidate.locale !== 'en' && candidate.locale !== 'ja') ||
			candidate.routingOrder !== 1 ||
			candidate.status !== 'pending'
		) {
			return null;
		}
		recipients.push({
			id: candidate.id,
			envelopeId: candidate.envelopeId,
			email: candidate.email,
			name: candidate.name,
			role: 'cc',
			locale: candidate.locale,
			routingOrder: 1,
			status: 'pending'
		});
	}
	return recipients;
}

/**
 * Verifies a stored durable issue receipt without re-sorting or re-normalizing
 * its persisted recipients, so corrupted ordering or duplicates fail closed.
 */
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
	if (recipients.length > 50) return false;
	const seenIds: Set<string> = new Set();
	const seenEmails: Set<string> = new Set();
	const storedCanonical: IssueCanonicalRecipient[] = [];

	for (let index: number = 0; index < recipients.length; index += 1) {
		const recipient: Recipient = recipients[index];
		if (
			recipient.envelopeId !== row.envelopeId ||
			!isUuidV7(recipient.id) ||
			seenIds.has(recipient.id) ||
			recipient.role !== 'cc' ||
			recipient.routingOrder !== 1 ||
			recipient.status !== 'pending' ||
			!isValidRecipientEmail(recipient.email) ||
			!isValidRecipientName(recipient.name) ||
			recipient.email !== normalizeRecipientEmail(recipient.email) ||
			recipient.name !== normalizeRecipientName(recipient.name) ||
			seenEmails.has(recipient.email)
		) {
			return false;
		}
		if (index > 0 && compareCodePoints(recipients[index - 1].email, recipient.email) >= 0) {
			return false;
		}
		seenIds.add(recipient.id);
		seenEmails.add(recipient.email);
		storedCanonical.push({
			email: recipient.email,
			name: recipient.name,
			role: 'cc',
			locale: recipient.locale,
			routingOrder: 1
		});
	}

	const expectedFingerprint: string = await fingerprintIssueRequest({
		expectedGeneration: row.expectedGeneration,
		recipients: storedCanonical
	});
	if (row.requestHash !== expectedFingerprint) return false;

	const documents: readonly SentAuditDocument[] | null = parseSentAuditDocuments(
		row.sentDocumentsJson,
		row.documentCount
	);
	if (documents === null) return false;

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
		documents
	});
	if (row.issueAuditPayloadJson !== expectedIssuePayload) return false;

	const expectedCompletedPayload: string = issueCompletedAuditPayloadJson({
		completedAt: row.issuedAt,
		issueAuditEventId: row.issueAuditEventId,
		sentCommitSha: row.commitSha
	});
	return row.completedAuditPayloadJson === expectedCompletedPayload;
}

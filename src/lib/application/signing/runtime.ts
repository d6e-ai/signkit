import { env } from '$env/dynamic/private';
import { D1RecipientAccessStore } from '$lib/adapters/db/d1-recipient-access-store';
import { D1RecipientApproveStore } from '$lib/adapters/db/d1-recipient-approve-store';
import { D1RecipientDeclineStore } from '$lib/adapters/db/d1-recipient-decline-store';
import { D1RecipientDeclinedReceiptStore } from '$lib/adapters/db/d1-recipient-declined-receipt-store';
import { D1RecipientCompletedReceiptStore } from '$lib/adapters/db/d1-recipient-completed-receipt-store';
import { D1RecipientFieldDeclarationStore } from '$lib/adapters/db/d1-recipient-field-declaration-store';
import { D1RecipientSignerChangeStore } from '$lib/adapters/db/d1-recipient-signer-change-store';
import { D1RecipientSignStore } from '$lib/adapters/db/d1-recipient-sign-store';
import { D1RecipientViewStore } from '$lib/adapters/db/d1-recipient-view-store';
import { D1SignatureAssetLedger } from '$lib/adapters/db/d1-signature-asset-ledger';
import { D1EnvelopeSentPdfStore } from '$lib/adapters/db/d1-envelope-sent-pdf-store';
import { D1EnvelopeSentDocumentStore } from '$lib/adapters/db/d1-envelope-sent-document-store';
import { R2ObjectStore } from '$lib/adapters/object/r2';
import type { ObjectStore } from '$lib/ports/object-store';
import { RecipientAccessService, type RecipientAccessApplicationPort } from './recipient-access';
import {
	RecipientWorkspaceService,
	type RecipientWorkspaceApplicationPort
} from './recipient-workspace';
import {
	RecipientSentPdfService,
	type RecipientSentPdfApplicationPort
} from './recipient-sent-pdf';
import {
	RecipientViewedApplication,
	type RecipientViewedApplicationPort
} from './recipient-viewed';
import {
	RecipientDeclinedApplication,
	type RecipientDeclinedApplicationPort
} from './recipient-declined';
import {
	RecipientDeclinedReceiptApplication,
	type RecipientDeclinedReceiptApplicationPort
} from './recipient-declined-receipt';
import {
	RecipientCompletedReceiptApplication,
	type RecipientCompletedReceiptApplicationPort
} from './recipient-completed-receipt';
import {
	RecipientApprovedApplication,
	type RecipientApprovedApplicationPort
} from './recipient-approved';
import {
	RecipientSignedApplication,
	type RecipientSignedApplicationPort
} from './recipient-signed';
import {
	RecipientSignerChangeApplication,
	type RecipientSignerChangeApplicationPort
} from './recipient-signer-change';
import { AesGcmRecipientCapabilitySealer } from '$lib/security/delivery-capability';
import {
	SignatureAssetApplication,
	type SignatureAssetApplicationPort
} from '$lib/application/documents/signature-asset';

export interface RecipientAccessRuntimeContext {
	platform?: Readonly<App.Platform>;
}

export async function resolveRecipientAccessApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientAccessApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientAccessService(new D1RecipientAccessStore(database));
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientAccessApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientAccessApplication(databaseUrl);
}

export async function resolveRecipientWorkspaceApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientWorkspaceApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		const fields: D1RecipientFieldDeclarationStore = new D1RecipientFieldDeclarationStore(database);
		return new RecipientWorkspaceService(
			new RecipientAccessService(new D1RecipientAccessStore(database)),
			new D1EnvelopeSentDocumentStore(database),
			new D1EnvelopeSentPdfStore(database),
			(context) => fields.listOwnFields(context.envelopeId, context.recipientId)
		);
	}

	const configuration = objectStorageConfiguration();
	if (configuration === null) return null;
	const { resolveS3RecipientWorkspaceApplication } =
		await import('$lib/application/drafts/runtime-s3');
	return resolveS3RecipientWorkspaceApplication(configuration);
}

/**
 * The bytes of the sent agreement, resolved for whoever holds the recipient
 * session. Kept separate from the workspace resolver because the workspace
 * deliberately never touches object storage: page data carries geometry, and
 * only this path ever reads a document.
 */
export async function resolveRecipientSentPdfApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientSentPdfApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		const bucket: R2Bucket | undefined = context.platform.env.OBJECTS;
		if (database === undefined || bucket === undefined) return null;
		return new RecipientSentPdfService(
			new RecipientAccessService(new D1RecipientAccessStore(database)),
			new D1EnvelopeSentDocumentStore(database),
			new D1EnvelopeSentPdfStore(database),
			new R2ObjectStore(bucket)
		);
	}

	const configuration = objectStorageConfiguration();
	if (configuration === null) return null;
	const { resolveS3RecipientSentPdfApplication } =
		await import('$lib/application/drafts/runtime-s3');
	return resolveS3RecipientSentPdfApplication(configuration);
}

function objectStorageConfiguration(): {
	databaseUrl: string | undefined;
	endpoint: string | undefined;
	region: string | undefined;
	bucket: string | undefined;
	accessKeyId: string | undefined;
	secretAccessKey: string | undefined;
	forcePathStyle: string | undefined;
} | null {
	const configuration = {
		databaseUrl: env.DATABASE_URL,
		endpoint: env.S3_ENDPOINT,
		region: env.S3_REGION,
		bucket: env.S3_BUCKET,
		accessKeyId: env.S3_ACCESS_KEY_ID,
		secretAccessKey: env.S3_SECRET_ACCESS_KEY,
		forcePathStyle: env.S3_FORCE_PATH_STYLE
	};
	if (Object.values(configuration).every((value: string | undefined): boolean => !value?.trim())) {
		return null;
	}
	return configuration;
}

export async function resolveRecipientViewedApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientViewedApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientViewedApplication(
			new RecipientAccessService(new D1RecipientAccessStore(database)),
			new D1RecipientViewStore(database)
		);
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientViewedApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientViewedApplication(databaseUrl);
}

export async function resolveRecipientDeclinedApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientDeclinedApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientDeclinedApplication(new D1RecipientDeclineStore(database));
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientDeclinedApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientDeclinedApplication(databaseUrl);
}

export async function resolveRecipientDeclinedReceiptApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientDeclinedReceiptApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientDeclinedReceiptApplication(new D1RecipientDeclinedReceiptStore(database));
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientDeclinedReceiptApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientDeclinedReceiptApplication(databaseUrl);
}

export async function resolveRecipientCompletedReceiptApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientCompletedReceiptApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientCompletedReceiptApplication(new D1RecipientCompletedReceiptStore(database));
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientCompletedReceiptApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientCompletedReceiptApplication(databaseUrl);
}

export async function resolveRecipientApprovedApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientApprovedApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientApprovedApplication(new D1RecipientApproveStore(database));
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientApprovedApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientApprovedApplication(databaseUrl);
}

export async function resolveRecipientSignerChangeApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientSignerChangeApplicationPort | null> {
	// The new signer's link is sealed for delivery exactly as at send time.
	const encodedKey: string | undefined = env.DELIVERY_ENCRYPTION_KEY;
	if (encodedKey === undefined || encodedKey.trim().length === 0) return null;
	const sealer: AesGcmRecipientCapabilitySealer = new AesGcmRecipientCapabilitySealer(encodedKey);
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		if (database === undefined) return null;
		return new RecipientSignerChangeApplication(new D1RecipientSignerChangeStore(database), sealer);
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresRecipientSignerChangeApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientSignerChangeApplication(databaseUrl, sealer);
}

export async function resolveRecipientSignedApplication(
	context: RecipientAccessRuntimeContext
): Promise<RecipientSignedApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		const bucket: R2Bucket | undefined = context.platform.env.OBJECTS;
		if (database === undefined) return null;
		return new RecipientSignedApplication(
			new D1RecipientSignStore(database),
			undefined,
			undefined,
			bucket === undefined ? null : new R2ObjectStore(bucket),
			bucket === undefined ? null : new D1SignatureAssetLedger(database),
			new D1EnvelopeSentDocumentStore(database)
		);
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	// Signing itself needs only PostgreSQL: a deployment with no S3 configured
	// at all keeps signing, it just has nothing to verify a drawn asset
	// reference against, so such a reference fails closed as invalid rather
	// than this resolver refusing to start. A *partial* S3 configuration still
	// throws, the same as every other S3-backed resolver here.
	const configuration = objectStorageConfiguration();
	const hasS3Configuration: boolean =
		configuration !== null &&
		[
			configuration.endpoint,
			configuration.region,
			configuration.bucket,
			configuration.accessKeyId,
			configuration.secretAccessKey
		].some((value: string | undefined): boolean => Boolean(value?.trim()));
	let signatureAssets: ObjectStore | null = null;
	if (hasS3Configuration && configuration !== null) {
		const { resolveS3ObjectStore } = await import('$lib/application/drafts/runtime-s3');
		signatureAssets = resolveS3ObjectStore(configuration);
	}
	const { resolvePostgresRecipientSignedApplication } =
		await import('$lib/application/envelopes/runtime-postgres');
	return resolvePostgresRecipientSignedApplication(databaseUrl, signatureAssets);
}

export async function resolveSignatureAssetApplication(
	context: RecipientAccessRuntimeContext
): Promise<SignatureAssetApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		const bucket: R2Bucket | undefined = context.platform.env.OBJECTS;
		if (database === undefined || bucket === undefined) return null;
		return new SignatureAssetApplication(
			new RecipientAccessService(new D1RecipientAccessStore(database)),
			new R2ObjectStore(bucket),
			new D1SignatureAssetLedger(database)
		);
	}

	const configuration = {
		databaseUrl: env.DATABASE_URL,
		endpoint: env.S3_ENDPOINT,
		region: env.S3_REGION,
		bucket: env.S3_BUCKET,
		accessKeyId: env.S3_ACCESS_KEY_ID,
		secretAccessKey: env.S3_SECRET_ACCESS_KEY,
		forcePathStyle: env.S3_FORCE_PATH_STYLE
	};
	if (Object.values(configuration).every((value: string | undefined): boolean => !value?.trim())) {
		return null;
	}
	const { resolveS3ObjectStore } = await import('$lib/application/drafts/runtime-s3');
	const { resolvePostgresRecipientAccessApplication, resolvePostgresSignatureAssetLedger } =
		await import('$lib/application/envelopes/runtime-postgres');
	const objects: ObjectStore = resolveS3ObjectStore(configuration);
	const databaseUrl: string = configuration.databaseUrl as string;
	return new SignatureAssetApplication(
		resolvePostgresRecipientAccessApplication(databaseUrl),
		objects,
		resolvePostgresSignatureAssetLedger(databaseUrl)
	);
}

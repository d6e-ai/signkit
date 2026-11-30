import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isOperatorApiPath } from '$lib/navigation/operator-api-surface';
import { openApiDocument } from './document';

const API_ROOT = 'src/routes/api/v1';
const HANDLER_EXPORT = /^export const (GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/gm;
const OPENAPI_METHODS = [
	'get',
	'put',
	'post',
	'delete',
	'options',
	'head',
	'patch',
	'trace'
] as const;

interface RouteOperation {
	path: string;
	method: string;
}

function collectServerFiles(dir: string, acc: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectServerFiles(full, acc);
			continue;
		}
		if (entry.name === '+server.ts') acc.push(full);
	}
	return acc;
}

function fileToOpenApiPath(file: string): string {
	const relative = file.slice(`${API_ROOT}/`.length).replace(/\/\+server\.ts$/, '');
	if (relative === '+server.ts' || relative.length === 0) return '/api/v1';
	const suffix = relative
		.split('/')
		.map((segment) => segment.replace(/\[([^\]]+)\]/g, '{$1}'))
		.join('/');
	return `/api/v1/${suffix}`;
}

function exportedMethods(file: string): string[] {
	const source = readFileSync(file, 'utf8');
	const methods = new Set<string>();
	for (const match of source.matchAll(HANDLER_EXPORT)) {
		methods.add(match[1].toLowerCase());
	}
	return [...methods].sort();
}

function shippedApiV1Operations(): RouteOperation[] {
	const operations: RouteOperation[] = [];
	for (const file of collectServerFiles(API_ROOT)) {
		const path = fileToOpenApiPath(file);
		for (const method of exportedMethods(file)) {
			operations.push({ path, method });
		}
	}
	return operations.sort(compareOperations);
}

function openApiOperations(document: Record<string, unknown>): RouteOperation[] {
	const paths = document.paths as Record<string, Record<string, unknown>>;
	const operations: RouteOperation[] = [];
	for (const [path, item] of Object.entries(paths)) {
		for (const method of OPENAPI_METHODS) {
			if (item[method] !== undefined) operations.push({ path, method });
		}
	}
	return operations.sort(compareOperations);
}

function compareOperations(left: RouteOperation, right: RouteOperation): number {
	return `${left.path} ${left.method}`.localeCompare(`${right.path} ${right.method}`);
}

function pathItem(
	document: Record<string, unknown>,
	path: string
): Record<string, Record<string, unknown>> {
	const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
	const item = paths[path];
	expect(item).toBeDefined();
	return item;
}

describe('OpenAPI 3.1 /api/v1 route parity', () => {
	it('enumerates every shipped public/operator handler exactly once', () => {
		const document = openApiDocument();
		expect(openApiOperations(document)).toEqual(shippedApiV1Operations());
	});

	it('advertises browserless recipient operations without granting sender API-key authority', () => {
		const document = openApiDocument();
		for (const path of [
			'/api/v1/recipient/context',
			'/api/v1/recipient/documents',
			'/api/v1/recipient/documents/{envelopeId}.pdf',
			'/api/v1/recipient/viewed',
			'/api/v1/recipient/sign',
			'/api/v1/recipient/approve',
			'/api/v1/recipient/decline',
			'/api/v1/recipient/signer-change'
		]) {
			const operation = pathItem(document, path);
			for (const method of Object.values(operation)) {
				expect(method.security).toEqual([{ RecipientCapability: [] }]);
			}
		}
		for (const path of [
			'/api/v1/recipient/viewed',
			'/api/v1/recipient/sign',
			'/api/v1/recipient/approve',
			'/api/v1/recipient/decline',
			'/api/v1/recipient/signer-change'
		]) {
			expect(pathItem(document, path).post.parameters).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true })
				])
			);
		}
	});

	it('documents the webhook destination allowlist default-deny on creation', () => {
		const document = openApiDocument();
		const post = pathItem(document, '/api/v1/webhooks').post;
		expect(post.description).toContain('SIGNKIT_WEBHOOK_ALLOWED_HOSTS');
		expect(post.description).toContain('denies creation by default');
		const urlSchema = (
			post.requestBody as {
				content: {
					'application/json': {
						schema: { properties: { url: { description: string } } };
					};
				};
			}
		).content['application/json'].schema.properties.url;
		expect(urlSchema.description).toContain('allowlisted');
	});

	it('documents session-only reissue aliases with UUIDv7, idempotency, and no API-key security', () => {
		const document = openApiDocument();
		for (const path of [
			'/api/v1/envelopes/{envelopeId}/reissue',
			'/api/v1/envelopes/{envelopeId}/recipients/{recipientId}/reissue'
		]) {
			const post = pathItem(document, path).post;
			expect(post.security).toEqual([{ SessionCookie: [] }, { D6eAccessToken: [] }]);
			const parameters = post.parameters as Array<{
				name: string;
				in: string;
				required: boolean;
				schema?: { pattern?: string };
			}>;
			expect(parameters).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: 'envelopeId', in: 'path', required: true }),
					expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true })
				])
			);
			const envelopeId = parameters.find((parameter) => parameter.name === 'envelopeId');
			expect(envelopeId?.schema?.pattern).toContain('-7');
			const bodySchema = (
				post.requestBody as {
					content: { 'application/json': { schema: { additionalProperties: boolean } } };
				}
			).content['application/json'].schema;
			expect(bodySchema.additionalProperties).toBe(false);
		}
	});

	it('documents owner-scoped contacts without putting search PII in URLs or cursors', () => {
		const document = openApiDocument();
		const collection = pathItem(document, '/api/v1/contacts');
		const search = pathItem(document, '/api/v1/contacts/search').post;
		const item = pathItem(document, '/api/v1/contacts/{contactId}');

		for (const operation of [collection.get, collection.post, search, item.put, item.delete]) {
			expect(operation.security).toEqual([{ SessionCookie: [] }, { D6eAccessToken: [] }]);
			expect(operation.security).not.toEqual(expect.arrayContaining([{ SignKitApiKey: [] }]));
		}

		const listParameters = collection.get.parameters as Array<{
			name: string;
			in: string;
			description?: string;
		}>;
		expect(listParameters.map((parameter) => parameter.name)).toEqual(['cursor', 'limit']);
		expect(listParameters.find((parameter) => parameter.name === 'cursor')?.description).toContain(
			'no name, email address, or search text'
		);
		expect(search.parameters).toBeUndefined();

		const searchSchema = (
			search.requestBody as {
				content: {
					'application/json': {
						schema: {
							required: string[];
							additionalProperties: boolean;
							properties: Record<string, unknown>;
						};
					};
				};
			}
		).content['application/json'].schema;
		expect(searchSchema.required).toEqual(['query']);
		expect(searchSchema.additionalProperties).toBe(false);
		expect(Object.keys(searchSchema.properties).sort()).toEqual(['cursor', 'limit', 'query']);

		for (const operation of [collection.post, item.put, item.delete]) {
			expect(operation.parameters).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true })
				])
			);
		}
		expect(collection.get.parameters).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'Idempotency-Key' })])
		);
		expect(search.parameters).toBeUndefined();

		for (const operation of [collection.post, search, item.put, item.delete]) {
			const schema = (
				operation.requestBody as {
					content: {
						'application/json': {
							schema: {
								additionalProperties: boolean;
								properties: Record<string, { maximum?: number }>;
							};
						};
					};
				}
			).content['application/json'].schema;
			expect(schema.additionalProperties).toBe(false);
		}

		const updateSchema = (
			item.put.requestBody as {
				content: {
					'application/json': { schema: { properties: { expectedVersion: { maximum: number } } } };
				};
			}
		).content['application/json'].schema;
		const deleteSchema = (
			item.delete.requestBody as {
				content: {
					'application/json': {
						schema: { properties: { expectedVersion: { maximum: number } } };
					};
				};
			}
		).content['application/json'].schema;
		expect(updateSchema.properties.expectedVersion.maximum).toBe(2_147_483_646);
		expect(deleteSchema.properties.expectedVersion.maximum).toBe(2_147_483_647);

		const contactSchema = (
			document.components as {
				schemas: { Contact: { properties: { version: { maximum: number } } } };
			}
		).schemas.Contact;
		expect(contactSchema.properties.version.maximum).toBe(2_147_483_647);
	});

	it('documents operator evidence and PDF aliases with envelopes:read auth and no internal keys', () => {
		const document = openApiDocument();
		const evidenceFormat = {
			name: 'format',
			in: 'query',
			schema: { type: 'string', enum: ['json', 'markdown'], default: 'json' }
		};
		for (const path of [
			'/api/v1/envelopes/{envelopeId}/evidence',
			'/api/v1/envelopes/{envelopeId}/completion-artifact/evidence'
		]) {
			const get = pathItem(document, path).get;
			expect(get.security).toEqual([
				{ SignKitApiKey: [] },
				{ SessionCookie: [] },
				{ D6eAccessToken: [] }
			]);
			expect(get.parameters).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: 'envelopeId', in: 'path', required: true }),
					expect.objectContaining(evidenceFormat)
				])
			);
			const content = (get.responses as { '200': { content: Record<string, unknown> } })['200']
				.content;
			expect(content).toHaveProperty('application/json');
			expect(content).toHaveProperty('text/markdown');
			expect(content).not.toHaveProperty('application/pdf');
		}

		for (const path of [
			'/api/v1/envelopes/{envelopeId}/pdf',
			'/api/v1/envelopes/{envelopeId}/completion-artifact/pdf'
		]) {
			const get = pathItem(document, path).get;
			expect(get.security).toEqual([
				{ SignKitApiKey: [] },
				{ SessionCookie: [] },
				{ D6eAccessToken: [] }
			]);
			const content = (get.responses as { '200': { content: Record<string, unknown> } })['200']
				.content;
			expect(content).toHaveProperty('application/pdf');
		}

		expect(JSON.stringify(document)).not.toContain('repositoryArchiveKey');
	});

	it('documents signature-asset upload as cookie, PNG, UUIDv7 query, and 64 KiB bound', () => {
		const document = openApiDocument();
		const post = pathItem(document, '/api/v1/signing/signature-assets').post;
		expect(post.security).toEqual([{ RecipientSessionCookie: [] }]);
		expect(post.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'envelopeId', in: 'query', required: true }),
				expect.objectContaining({ name: 'recipientId', in: 'query', required: true })
			])
		);
		const requestBody = post.requestBody as {
			description: string;
			content: { 'image/png': unknown };
		};
		expect(requestBody.content['image/png']).toBeDefined();
		expect(requestBody.description).toContain('65536');
		expect(post.parameters).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'Idempotency-Key' })])
		);
		expect(
			(post.responses as { '201': { content: { 'application/json': { schema: unknown } } } })['201']
				.content['application/json'].schema
		).toEqual(
			expect.objectContaining({
				required: ['assetRef'],
				additionalProperties: false
			})
		);
	});

	it('documents the dashboard worklist as session-only, with bounded query parameters and a public, archive-key-free response', () => {
		const document = openApiDocument();
		const get = pathItem(document, '/api/v1/dashboard').get;

		// Session-only authority: never an API-key fallback.
		expect(get.security).toEqual([{ SessionCookie: [] }, { D6eAccessToken: [] }]);
		expect(get.security).not.toEqual(expect.arrayContaining([{ SignKitApiKey: [] }]));

		const parameters = get.parameters as Array<{
			name: string;
			in: string;
			required?: boolean;
			schema?: Record<string, unknown>;
		}>;
		expect(parameters.map((parameter) => parameter.name).sort()).toEqual([
			'cursor',
			'limit',
			'q',
			'view'
		]);
		// No caller/email parameter is ever advertised: the caller is always
		// the authenticated session.
		expect(parameters.some((parameter) => /email|caller|user/i.test(parameter.name))).toBe(false);

		const view = parameters.find((parameter) => parameter.name === 'view');
		expect(view?.schema).toMatchObject({
			enum: ['all', 'action_required', 'waiting', 'drafts', 'completed'],
			default: 'all'
		});
		const q = parameters.find((parameter) => parameter.name === 'q');
		expect(q?.schema).toMatchObject({ type: 'string', maxLength: 200 });
		const cursor = parameters.find((parameter) => parameter.name === 'cursor');
		expect(cursor?.required).toBeFalsy();
		expect(cursor?.schema).toMatchObject({ pattern: '^[A-Za-z0-9_-]{1,2000}$' });
		const limit = parameters.find((parameter) => parameter.name === 'limit');
		expect(limit?.schema).toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 25 });

		const responses = get.responses as Record<string, { content?: Record<string, unknown> }>;
		for (const status of ['400', '401', '403', '502', '503']) {
			expect(responses[status]?.content).toHaveProperty('application/problem+json');
		}

		const pageSchema = (
			responses['200'] as { content: { 'application/json': { schema: { $ref: string } } } }
		).content['application/json'].schema;
		expect(pageSchema).toEqual({ $ref: '#/components/schemas/DashboardPage' });

		const schemas = (document.components as { schemas: Record<string, Record<string, unknown>> })
			.schemas;
		expect(schemas.DashboardPage.required).toEqual(['items', 'nextCursor', 'counts']);
		expect(schemas.DashboardPage.additionalProperties).toBe(false);
		expect(schemas.DashboardCounts.required).toEqual([
			'all',
			'actionRequired',
			'waiting',
			'drafts',
			'completed'
		]);

		const dashboardItem = schemas.DashboardItem;
		expect(dashboardItem.additionalProperties).toBe(false);
		expect(dashboardItem.required).toEqual(
			expect.arrayContaining([
				'envelope',
				'recipient',
				'recipientCount',
				'completedRecipientCount',
				'actionableRecipientCount',
				'nextRecipient',
				'actionRequired'
			])
		);
		const itemProperties = dashboardItem.properties as Record<string, { type?: string }>;
		expect(itemProperties.envelope).toEqual({ $ref: '#/components/schemas/Envelope' });
		expect(itemProperties.actionRequired.type).toBe('boolean');

		// The envelope projection embedded in the worklist is the same public
		// shape used elsewhere, which never carries the internal archive key.
		expect(JSON.stringify(document)).not.toContain('repositoryArchiveKey');

		const recipientSummary = schemas.DashboardRecipientSummary;
		expect(recipientSummary.additionalProperties).toBe(false);
		expect(recipientSummary.required).toEqual(['name', 'email']);
	});

	it('documents public completion PDF format and opaque non-RFC9457 failures', () => {
		const document = openApiDocument();
		const get = pathItem(document, '/api/v1/completion-artifacts').get;
		expect(get.security).toEqual([{ CompletionArtifactGrant: [] }]);
		expect(get.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'format',
					in: 'query',
					schema: { type: 'string', enum: ['json', 'markdown', 'pdf'] }
				})
			])
		);
		const responses = get.responses as Record<string, { content: Record<string, unknown> }>;
		expect(responses['200'].content).toHaveProperty('application/json');
		expect(responses['200'].content).toHaveProperty('text/markdown');
		expect(responses['200'].content).toHaveProperty('application/pdf');
		expect(responses['404'].content).toHaveProperty('text/plain');
		expect(responses['404'].content).not.toHaveProperty('application/problem+json');
		expect(responses['500'].content).toHaveProperty('text/plain');
		expect(responses['500'].content).not.toHaveProperty('application/problem+json');
	});

	it('offers the d6e-auth access token exactly where the operator session is accepted', () => {
		const document = openApiDocument() as {
			paths: Record<string, Record<string, { security?: Record<string, unknown>[] }>>;
			components: { securitySchemes: Record<string, { scheme?: string; bearerFormat?: string }> };
		};
		expect(document.components.securitySchemes.D6eAccessToken).toEqual(
			expect.objectContaining({ scheme: 'bearer', bearerFormat: 'JWT' })
		);
		let sessionOperations: number = 0;
		for (const [path, item] of Object.entries(document.paths)) {
			for (const operation of Object.values(item)) {
				const security: Record<string, unknown>[] = operation.security ?? [];
				const session: boolean = security.some((requirement) => 'SessionCookie' in requirement);
				const accessToken: boolean = security.some(
					(requirement) => 'D6eAccessToken' in requirement
				);
				expect(accessToken, path).toBe(session);
				// The hooks verify an access token only on the operator API surface, so
				// documenting it anywhere else would promise authentication that never
				// happens.
				if (session) {
					expect(isOperatorApiPath(path), path).toBe(true);
					sessionOperations += 1;
				}
			}
		}
		expect(sessionOperations).toBeGreaterThan(0);
	});

	it('documents the capability identification fields a console reads', () => {
		const get = pathItem(openApiDocument(), '/api/v1/system/capabilities').get;
		const schema = (
			get.responses as {
				'200': { content: { 'application/json': { schema: { required: string[] } } } };
			}
		)['200'].content['application/json'].schema;
		expect(schema.required).toEqual(
			expect.arrayContaining(['name', 'apiVersion', 'version', 'runtime', 'publicOrigin'])
		);
		expect(get.security).toEqual([]);
	});
});

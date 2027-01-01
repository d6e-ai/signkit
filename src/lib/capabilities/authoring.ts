export const authoringCapabilities = {
	draftHistory: {
		format: 'git',
		archive: 'gzip',
		trackedFiles: ['document-set.json', 'documents/*.md'],
		commitEndpoint: '/api/v1/envelopes/{envelopeId}/draft/commits',
		revisionListEndpoint: '/api/v1/envelopes/{envelopeId}/revisions',
		revisionReadEndpoint: '/api/v1/envelopes/{envelopeId}/revisions/{revisionRef}',
		revisionDiffEndpoint: '/api/v1/envelopes/{envelopeId}/revisions/diff',
		docxImportEndpoint: '/api/v1/envelopes/{envelopeId}/draft/docx',
		pdfUploadEndpoint: '/api/v1/envelopes/{envelopeId}/documents/pdf',
		documentOrderEndpoint: '/api/v1/envelopes/{envelopeId}/documents/order',
		docxExportEndpoint: '/api/v1/envelopes/{envelopeId}/docx',
		concurrency: 'expected-generation',
		idempotency: 'required'
	},
	readiness: {
		endpoint: '/api/v1/envelopes/{envelopeId}/ready',
		recipients: 'complete-graph',
		actionableRoles: ['signer', 'approver'],
		observerRoles: ['viewer'],
		preSendOnlyRoles: ['prefill'],
		signatureDisplayName: true,
		signerChange: true,
		concurrency: 'expected-generation',
		idempotency: 'required'
	},
	reopen: {
		endpoint: '/api/v1/envelopes/{envelopeId}/reopen',
		concurrency: 'expected-generation-field-generation-and-latest-ready-audit-event',
		preserves: ['recipients', 'repository-head', 'repository-generation'],
		clears: ['fields'],
		increments: 'field-generation',
		idempotency: 'required'
	},
	authoringFields: {
		readEndpoint: '/api/v1/envelopes/{envelopeId}/fields',
		replaceEndpoint: '/api/v1/envelopes/{envelopeId}/fields',
		authentication: 'drafts:write',
		labels: 'authoring-get-only'
	},
	sending: {
		endpoint: '/api/v1/envelopes/{envelopeId}/send',
		concurrency: 'expected-generation-and-latest-ready-audit-event',
		delivery: 'durable-outbox',
		idempotency: 'required'
	},
	issuing: {
		endpoint: '/api/v1/envelopes/{envelopeId}/issue',
		recipients: 'optional-cc-only',
		concurrency: 'expected-generation',
		idempotency: 'required'
	},
	voiding: {
		endpoint: '/api/v1/envelopes/{envelopeId}/void',
		authentication: 'instance-session-or-api-key',
		concurrency: 'expected-status-and-generation',
		terminalCleanup: 'atomic',
		idempotency: 'required'
	},
	delivery: {
		statusEndpoint: '/api/v1/envelopes/{envelopeId}/deliveries',
		workerEndpoint: '/api/v1/system/deliveries/drain',
		workerAuthentication: 'bearer-secret',
		semantics: 'at-least-once',
		transports: {
			cloudflare: 'email-binding',
			node: 'smtp-or-cloudflare-email-rest'
		}
	},
	recipientAccess: {
		endpoint: '/api/v1/signing/context',
		documentsEndpoint: '/api/v1/signing/documents',
		viewedEndpoint: '/api/v1/signing/viewed',
		declineEndpoint: '/api/v1/signing/decline',
		approveEndpoint: '/api/v1/signing/approve',
		signEndpoint: '/api/v1/signing/sign',
		signerChangeEndpoint: '/api/v1/signing/signer-change',
		linkExchange: '/s/{capability}',
		webSurface: '/{locale}/sign/{envelopeId}',
		authentication: 'bearer-capability',
		browserSession: 'envelope-scoped-encrypted-http-only-cookie',
		terminalDeclineReceipt: {
			browserSession: 'purpose-separated-envelope-scoped-encrypted-http-only-cookie',
			revalidation: 'command-audit-and-terminal-projection',
			retentionDays: 30,
			documentAccess: false,
			mutations: false
		},
		mutations: 'same-origin-cookie-context',
		browserless: {
			contextEndpoint: '/api/v1/recipient/context',
			documentsEndpoint: '/api/v1/recipient/documents',
			documentPdfEndpoint: '/api/v1/recipient/documents/{envelopeId}.pdf',
			viewedEndpoint: '/api/v1/recipient/viewed',
			signEndpoint: '/api/v1/recipient/sign',
			approveEndpoint: '/api/v1/recipient/approve',
			declineEndpoint: '/api/v1/recipient/decline',
			signerChangeEndpoint: '/api/v1/recipient/signer-change',
			authentication: 'recipient-bearer-capability-only'
		},
		roles: ['signer', 'approver', 'viewer'],
		states: ['sent', 'in_progress'],
		cache: 'no-store'
	}
} as const;

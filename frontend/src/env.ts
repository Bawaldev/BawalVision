import { defineEnvVars } from '@sveltejs/kit/env';

const optional = (value: string | undefined) => (value ?? '').trim();

export const variables = defineEnvVars({
	PUBLIC_GA_MEASUREMENT_ID: { public: true, schema: optional },
	PUBLIC_CAMERA_RELAY_URL: { public: true, schema: optional },
	PUBLIC_CAMERA_RELAY_DEVICE: {
		public: true,
		schema: (value: string | undefined) => optional(value) || 'default'
	},
	FRONTEND_RATE_LIMIT_RPS: { schema: optional },
	FRONTEND_RATE_LIMIT_BURST: { schema: optional },
	BACKEND_MODE: { schema: optional },
	BAWAL_BACKEND_MODE: { schema: optional },
	AWS_LAMBDA_URL: { schema: optional },
	BAWAL_LAMBDA_URL: { schema: optional },
	BAWAL_LAMBDA_ENDPOINT: { schema: optional },
	BACKEND_URL: { schema: optional },
	PUBLIC_API_URL: { schema: optional },
	BAWAL_LAMBDA_AUTH_TOKEN: { schema: optional },
	BAWAL_ADMIN_TOKEN: { schema: optional }
});

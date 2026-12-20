// Synthetic gateway environment for isolated MongoDB rehearsals only.
export const fixtureRuntime = {
    key: 'test',
    settings: {
        SERVER_DATABASE_URL: 'mongodb://127.0.0.1/fixture',
        SERVER_AUTH_SECRET: 'fixture',
        SERVER_CONFIG_ENCRYPTION_KEY: 'test'
    },
    namespace: () => undefined
};

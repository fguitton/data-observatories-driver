import { queryOptions, type QueryClient } from '@tanstack/react-query';

import { $getAuthSession, $getUser } from './functions';

export const authQueryOptions = () =>
    queryOptions({
        queryKey: ['user'],
        refetchInterval: 30000,
        queryFn: ({ signal }) => $getUser({ signal })
    });

export type AuthQueryResult = Awaited<ReturnType<typeof $getUser>>;

export function loadUserWithRevalidation(client: QueryClient): Promise<AuthQueryResult> {
    const options = authQueryOptions();
    const cachedUser = client.getQueryData(options.queryKey);
    const request = client.query(options);
    if (cachedUser === undefined) return request;

    void request.catch(() => {});
    return Promise.resolve(cachedUser);
}

export const authSessionQueryOptions = () =>
    queryOptions({
        queryKey: ['auth', 'session'],
        queryFn: ({ signal }) => $getAuthSession({ signal })
    });

export type AuthSessionQueryResult = Awaited<ReturnType<typeof $getAuthSession>>;

import Provider, { errors, type Configuration } from 'oidc-provider';
import { env } from '../lib/db.ts';
import { DynamoAdapter, loadSecrets } from './store.ts';

/** コネクタの URL。トークンの宛先になる */
export const bankResource = env('RESOURCE');

/** 接続を許すクライアントは、Claude が公開する識別情報だけ */
const CLIENT_HOSTS = new Set(['claude.ai', 'claude.com', 'www.claude.ai', 'www.claude.com']);
const isClaude = (id: string) => URL.canParse(id) && new URL(id).protocol === 'https:' && CLIENT_HOSTS.has(new URL(id).hostname);

export async function createProvider(issuer: string): Promise<Provider> {
  const { jwk, cookieKey } = await loadSecrets();
  const config: Configuration = {
    adapter: DynamoAdapter,
    jwks: { keys: [jwk] },
    cookies: { keys: [cookieKey] },
    // 自動テスト用。戻り先は手元の PC だけなので、第三者がトークンを受け取ることはできない
    clients: [{
      client_id: 'gekko-e2e', application_type: 'native', token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      redirect_uris: ['http://127.0.0.1/callback'],
    }],
    clientAuthMethods: ['none'],
    scopes: ['openid', 'offline_access'],
    findAccount: async (_ctx, id) => ({ accountId: id, claims: async () => ({ sub: id }) }),
    interactions: { url: (_ctx, i) => `/interaction/${i.uid}` },
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    ttl: { AccessToken: 3600, AuthorizationCode: 60, IdToken: 3600, Interaction: 900, Session: 900, Grant: 30 * 86400, RefreshToken: 30 * 86400 },
    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      clientIdMetadataDocument: {
        enabled: true, ack: 'draft-03',
        allowFetch: async (_ctx: unknown, id: string) => isClaude(id),
        allowClient: async (_ctx: unknown, client: { clientId: string }) => isClaude(client.clientId),
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => bankResource,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: unknown, r: string) => {
          if (r !== bankResource) throw new errors.InvalidTarget();
          return { scope: 'bank', audience: r, accessTokenTTL: 3600, accessTokenFormat: 'jwt', jwt: { sign: { alg: 'RS256' } } };
        },
      },
    } as Configuration['features'],
  };
  const provider = new Provider(issuer, config);
  provider.proxy = true;
  provider.on('server_error', (_ctx, e) => console.error('server_error', e));
  provider.on('authorization.error', (_ctx, e) => console.warn('authorization.error', e.message, (e as any).error_description));
  provider.on('grant.error', (_ctx, e) => console.warn('grant.error', e.message, (e as any).error_description));
  return provider;
}

import type { EmiratesIdentity, VerificationProvider } from '@nukhbapay/application';

const origin = 'https://stg-id.uaepass.ae';
const scope = 'urn:uae:digitalid:profile:general';
const unavailable = () => new Error('UAE PASS staging unavailable');

async function json(response: Response): Promise<Record<string, unknown>> {
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json') || !response.body) {
    await response.body?.cancel().catch(()=>undefined);
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) throw unavailable();
      chunks.push(value);
    }
  } catch { await reader.cancel().catch(()=>undefined); throw unavailable(); }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unavailable();
  return data as Record<string, unknown>;
}

export function createUaePassStagingVerifier(config: {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  transport: typeof fetch;
}): VerificationProvider {
  const callback = new URL(config.callbackUrl);
  if (!['https://staging.nukhbapay.com','https://localhost:3001'].includes(callback.origin) ||
      callback.pathname !== '/kiosk-api/remittance/verify' || callback.search || callback.hash ||
      callback.username || callback.password || !/^[A-Za-z0-9_.-]{3,128}$/.test(config.clientId) ||
      !/^[!-~]{3,512}$/.test(config.clientSecret)) throw unavailable();
  const basic = Buffer.from(config.clientId + ':' + config.clientSecret, 'utf8').toString('base64');
  return {
    origins: [origin],
    authorizationUrl(state: string) {
      const url = new URL('/idshub/authorize', origin);
      url.search = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: callback.href,
        scope, state, acr_values: 'urn:safelayer:tws:policies:authentication:level:low' }).toString();
      return url.href;
    },
    async exchange(code: string): Promise<EmiratesIdentity | null> {
      const url = new URL('/idshub/token', origin);
      url.search = new URLSearchParams({ grant_type: 'authorization_code', redirect_uri: callback.href, code }).toString();
      try {
        const signal = AbortSignal.timeout(8_000);
        const token = await json(await config.transport(url, {
          method: 'POST', signal, redirect: 'error', cache: 'no-store',
          headers: { authorization: 'Basic ' + basic, 'content-type': 'multipart/form-data' },
        }));
        const access = token['access_token'];
        if (token['token_type'] !== 'Bearer' || typeof access !== 'string' || !/^[A-Za-z0-9_.~-]{20,2048}$/.test(access) ||
            typeof token['scope'] !== 'string' || !token['scope'].split(' ').includes(scope)) throw unavailable();
        const profile = await json(await config.transport(new URL('/idshub/userinfo', origin), {
          signal, redirect: 'error', cache: 'no-store', headers: { authorization: 'Bearer ' + access },
        }));
        const assurance = profile['userType'], id = profile['idn'], subject = profile['uuid'], name = profile['fullnameEN'];
        if ((assurance !== 'SOP2' && assurance !== 'SOP3') ||
            typeof id !== 'string' || !/^784\d{12}$/.test(id) ||
            typeof subject !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(subject) ||
            typeof name !== 'string' || name.length > 160 || !name.trim()) return null;
        const identity: EmiratesIdentity = { emiratesId: id, subject, legalName: name.trim(), assurance };
        for (const [source, target, max] of [['email','email',254],['mobile','mobile',32],['nationalityEN','nationality',80]] as const) {
          const value = profile[source];
          if (value !== undefined) {
            if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) return null;
            identity[target] = value.trim();
          }
        }
        return identity;
      } catch { throw unavailable(); }
    },
  };
}

export function uaePassStagingLogoutUrl() {
  return origin + '/idshub/logout?' + new URLSearchParams({ redirect_uri: 'https://staging.nukhbapay.com/kiosk' });
}

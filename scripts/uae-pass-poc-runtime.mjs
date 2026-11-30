import { createUaePassStagingVerifier } from '../apps/admin-web/dist/uae-pass-staging.js';
import { createUaePassPoc } from '../apps/admin-web/dist/uae-pass-poc.js';

export function prepareUaePassPoc(env=process.env) {
  if (env.NUKHBAPAY_UAEPASS_POC !== 'enabled') return undefined;
  if (env.NUKHBAPAY_ENVIRONMENT !== 'aws-staging') throw new Error('UAE PASS POC requires staging');
  return createUaePassPoc(createUaePassStagingVerifier({
    clientId:'sandbox_stage',clientSecret:'sandbox_stage',
    callbackUrl:'https://staging.nukhbapay.com/kiosk-api/remittance/verify',transport:globalThis.fetch,
  }));
}

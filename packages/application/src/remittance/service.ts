import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { formatAed, parseAed } from '../../../domain/src/money.js';
import { calculateCatalogueSellingPrice, calculateRemittancePricing, validatePricingPolicy, type PricingPolicy } from '../../../domain/src/transfer-pricing.js';
import { paymentMethods, type Corridor, type CustomerEvidence, type EmiratesIdentity, type FundingProvider, type PaymentMethod,
  type RecipientInput, type RemittanceProvider, type RemittanceStore, type StoredQuote, type StoredTransfer,
  type VerificationProvider } from './contracts.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const terminal = new Set(['COMPLETED','FAILED','PAYMENT_FAILED','REVIEW_REQUIRED']);
const sessionMs = 10 * 60_000;

export class RemittanceError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409 | 503, readonly code: string) { super(code); }
}

interface IdentityVault {
  seal(identity: EmiratesIdentity): { identityKey: string; encryptedIdentity: string };
  open(record: CustomerEvidence): EmiratesIdentity;
}

function cleanText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function safeProviderUrl(value: string, origins: readonly string[]): string {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && origins.includes(url.origin) && !url.username && !url.password &&
        value.length <= 2048) return url.href;
  } catch { /* Use the same error for malformed and unapproved redirects. */ }
  throw new RemittanceError(503, 'PROVIDER_UNAVAILABLE');
}

function parseMoney(value: unknown, positive: boolean) {
  if (typeof value !== 'string') throw new RemittanceError(400, 'INVALID_AMOUNT');
  try {
    const amount = parseAed(value);
    if (positive && amount === 0n) throw new Error();
    return amount;
  } catch { throw new RemittanceError(400, 'INVALID_AMOUNT'); }
}

function checkedId(id: string) {
  if (!uuid.test(id)) throw new RemittanceError(400, 'INVALID_REFERENCE');
  return id;
}

function sessionKey(secret: string | undefined) {
  if (!secret || !opaque.test(secret)) throw new RemittanceError(401, 'SESSION_REQUIRED');
  return createHash('sha256').update(secret).digest('hex');
}

function publicQuote(quote: StoredQuote) {
  const { id, sendAmount, sendCurrency, fee, totalAmount, receiveAmount, receiveCurrency, customerRate, expiresAt } = quote;
  return { id, sendAmount, sendCurrency, fee, totalAmount, receiveAmount, receiveCurrency, customerRate, expiresAt };
}

function paymentRequest(transfer: StoredTransfer) {
  return { transferId: transfer.id, method: transfer.paymentMethod, amount: transfer.totalAmount, currency: transfer.sendCurrency };
}

export class RemittanceService {
  readonly #corridors: ReadonlyMap<string, Corridor>;
  readonly #methods: readonly PaymentMethod[];

  constructor(private readonly ports: {
    store: RemittanceStore;
    verification: VerificationProvider;
    provider: RemittanceProvider;
    funding: Readonly<Partial<Record<PaymentMethod, FundingProvider>>>;
    vault: IdentityVault;
    corridors: readonly Corridor[];
    authorizeExecution: (request: { phase:'COLLECT'; quoteId:string; method:PaymentMethod } |
      { phase:'DISBURSE'; quoteId:string; transferId:string; fundingReference:string }) => Promise<boolean>;
    now: () => Date;
  }) {
    this.#corridors = new Map(ports.corridors.map(c => [c.id, Object.freeze({ ...c })]));
    this.#methods = Object.freeze(paymentMethods.filter(method => ports.funding[method] !== undefined));
    if (!this.#corridors.size || this.#corridors.size !== ports.corridors.length ||
        [...this.#corridors.values()].some(c => !/^[A-Z0-9_-]{1,32}$/.test(c.id) ||
          !/^[A-Z]{2}$/.test(c.destinationCountry) || c.sendCurrency !== 'AED' ||
          !/^[A-Z]{3}$/.test(c.receiveCurrency) || c.payoutMethod !== 'BANK_ACCOUNT') || !this.#methods.length) {
      throw new Error('Invalid remittance configuration');
    }
  }

  capabilities() { return { available: true, corridors: [...this.#corridors.values()], paymentMethods: this.#methods }; }

  async begin(previous: string | undefined) {
    await this.end(previous);
    const secret = randomBytes(32).toString('base64url');
    const attemptId = randomUUID();
    const url = safeProviderUrl(this.ports.verification.authorizationUrl(attemptId), this.ports.verification.origins);
    await this.ports.store.createSession(sessionKey(secret), {
      attemptId, customerId: null, expiresAt: new Date(this.ports.now().getTime() + sessionMs).toISOString(),
    });
    return { secret, url, expiresInSeconds: sessionMs / 1000 };
  }

  async verifyCallback(secret: string | undefined, state: string, code: string) {
    const key = sessionKey(secret);
    if (!cleanText(code, 512) || !await this.ports.store.claimVerification(key, checkedId(state))) {
      throw new RemittanceError(403, 'VERIFICATION_REJECTED');
    }
    const identity = await this.ports.verification.exchange(code);
    if (!identity || !/^784\d{12}$/.test(identity.emiratesId) || !cleanText(identity.legalName, 160) ||
      !cleanText(identity.subject, 160) || !['SOP2','SOP3'].includes(identity.assurance)) {
      throw new RemittanceError(403, 'VERIFICATION_REJECTED');
    }
    const evidence = this.ports.vault.seal(identity);
    if (!await this.ports.store.completeVerification(key, { ...evidence, customerId: randomUUID() })) {
      throw new RemittanceError(401, 'SESSION_REQUIRED');
    }
  }

  async session(secret: string | undefined) {
    if (!secret || !opaque.test(secret)) return { state: 'START' } as const;
    const session = await this.ports.store.getSession(sessionKey(secret));
    return { state: session?.customerId ? 'VERIFIED' : session ? 'AWAITING_VERIFICATION' : 'START' } as const;
  }

  async quote(secret: string | undefined, corridorId: string, amount: unknown, recipient: RecipientInput) {
    const key = sessionKey(secret);
    const evidence = await this.ports.store.getEvidence(key);
    if (!evidence) throw new RemittanceError(403, 'VERIFICATION_REQUIRED');
    const corridor = this.#corridors.get(corridorId);
    if (!corridor) throw new RemittanceError(400, 'UNSUPPORTED_CORRIDOR');
    if (!cleanText(recipient.name, 120) || !/^[A-Z0-9-]{4,24}$/.test(recipient.routingCode) ||
      !/^[A-Z0-9]{6,34}$/.test(recipient.accountNumber) ||
      (corridor.destinationCountry === 'IN' && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(recipient.routingCode))) {
      throw new RemittanceError(400, 'INVALID_RECIPIENT');
    }
    const send = formatAed(parseMoney(amount, true));
    const approval = await this.ports.store.currentPricing('REMITTANCE',corridorId);
    if (!approval?.approved || approval.policy.kind !== 'REMITTANCE') throw new RemittanceError(503,'PRICING_UNAVAILABLE');
    const supplier = await this.ports.provider.supplierRate(this.ports.vault.open(evidence),corridor,recipient,send);
    const expected = calculateRemittancePricing(send,supplier.rate,approval.policy);
    const pricing = await this.ports.provider.quote(supplier.reference,expected.payout,expected.feeAed);
    let quote: StoredQuote;
    try {
      if (!cleanText(pricing.reference, 160) || formatAed(parseMoney(pricing.sendAmount, true)) !== send ||
        pricing.sendCurrency !== corridor.sendCurrency || pricing.receiveCurrency !== corridor.receiveCurrency ||
        !/(?:Z|[+-]\d{2}:\d{2})$/.test(pricing.expiresAt) ||
        !(Date.parse(pricing.expiresAt) > this.ports.now().getTime())) throw new Error();
      const fee = parseMoney(pricing.fee, false);
      const payout = formatAed(parseMoney(pricing.receiveAmount,true));
      if (payout !== expected.payout || formatAed(fee) !== expected.feeAed) throw new Error();
      quote = {
        id: randomUUID(), corridorId, customerId: evidence.customerId, reference: pricing.reference, sendAmount: send,
        sendCurrency: corridor.sendCurrency, fee: formatAed(fee), receiveAmount: payout,
        receiveCurrency: corridor.receiveCurrency, totalAmount: formatAed(parseMoney(send, true) + fee), expiresAt: pricing.expiresAt,
        pricingPolicyId:approval.id,supplierRate:expected.supplierRate,customerRate:expected.customerRate,grossProfitAed:expected.grossProfitAed,
      };
    } catch { throw new RemittanceError(503, 'QUOTE_UNAVAILABLE'); }
    if (!await this.ports.store.saveQuote(key, quote)) throw new RemittanceError(403, 'VERIFICATION_REQUIRED');
    return publicQuote(quote);
  }

  async startPayment(secret: string | undefined, quoteId: string, method: PaymentMethod) {
    const key = sessionKey(secret);
    const funding = this.ports.funding[method];
    if (!funding) throw new RemittanceError(400, 'PAYMENT_METHOD_UNAVAILABLE');
    if (!await this.ports.store.getEvidence(key)) throw new RemittanceError(403, 'VERIFICATION_REQUIRED');
    checkedId(quoteId);
    if (!await this.ports.authorizeExecution({phase:'COLLECT',quoteId,method})) throw new RemittanceError(503,'EXECUTION_DISABLED');
    const reserved = await this.ports.store.reserveTransfer(key, quoteId, method, randomUUID());
    if (!reserved) throw new RemittanceError(409, 'QUOTE_EXPIRED_OR_UNAVAILABLE');
    const { transfer } = reserved;
    if (!reserved.canStartPayment) return transfer;
    const payment = await funding.begin(paymentRequest(transfer)).catch(() => null);
    return payment?.url ? { ...transfer, paymentUrl: safeProviderUrl(payment.url, funding.origins) } : transfer;
  }

  async track(secret: string | undefined, transferId: string) {
    const key = sessionKey(secret);
    const transfer = await this.ports.store.findTransfer(key, checkedId(transferId));
    if (!transfer) throw new RemittanceError(403, 'TRANSFER_UNAVAILABLE');
    if (terminal.has(transfer.state)) return transfer;
    if (transfer.state === 'AWAITING_PAYMENT') {
      const funding = this.ports.funding[transfer.paymentMethod];
      if (!funding) throw new RemittanceError(503,'PAYMENT_METHOD_UNAVAILABLE');
      const evidence = await funding.status(paymentRequest(transfer));
      if (evidence.state === 'PENDING') return transfer;
      if (evidence.state === 'FAILED') return this.saveState(key, transfer.id, 'PAYMENT_FAILED');
      if (evidence.state !== 'CONFIRMED' || evidence.transferId !== transfer.id || !cleanText(evidence.reference, 160) ||
          evidence.currency !== transfer.sendCurrency || evidence.amount !== transfer.totalAmount) {
        return this.saveState(key, transfer.id, 'REVIEW_REQUIRED');
      }
      const allowed = await this.ports.authorizeExecution({
        phase:'DISBURSE',quoteId:transfer.quoteId,transferId:transfer.id,fundingReference:evidence.reference,
      }).catch(()=>false);
      const funded = await this.ports.store.recordFunding(key, transfer.id, evidence.reference,allowed);
      if (!funded) throw new RemittanceError(403, 'TRANSFER_UNAVAILABLE');
      if (!funded.canSubmit) return funded.transfer;
      const state = await this.ports.provider.submit(funded.quoteReference, transfer.id, evidence.reference).catch(() => null);
      return state ? this.savePayout(key, transfer.id, state) : funded.transfer;
    }
    const state = await this.ports.provider.status(transfer.id);
    return state ? this.savePayout(key, transfer.id, state) : transfer;
  }

  private async savePayout(key: string, id: string, state: 'PROCESSING' | 'COMPLETED' | 'FAILED') {
    if (!['PROCESSING','COMPLETED','FAILED'].includes(state)) throw new RemittanceError(503, 'PROVIDER_UNAVAILABLE');
    return this.saveState(key, id, state);
  }

  private async saveState(key: string, id: string, state: 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'PAYMENT_FAILED' | 'REVIEW_REQUIRED') {
    const saved = await this.ports.store.updateTransfer(key, id, state);
    if (!saved) throw new RemittanceError(403, 'TRANSFER_UNAVAILABLE');
    return saved;
  }

  async end(secret: string | undefined) { if (secret && opaque.test(secret)) await this.ports.store.closeSession(sessionKey(secret)); }
  staffCanRead(staffId: string) { return this.ports.store.staffCanRead(staffId); }
  staffTransfers(staffId: string) { return this.ports.store.staffTransfers(staffId); }
  staffPricing(staffId:string) { return this.ports.store.staffPricing(staffId); }

  proposePricing(staffId:string, scope:string, policy:PricingPolicy) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(scope) || policy.kind==='REMITTANCE' && !this.#corridors.has(scope)) {
      throw new RemittanceError(400,'INVALID_PRICING_SCOPE');
    }
    try { validatePricingPolicy(policy); } catch { throw new RemittanceError(400,'INVALID_PRICING_POLICY'); }
    return this.ports.store.proposePricing(staffId,randomUUID(),scope,policy);
  }

  approvePricing(staffId:string,id:string) { return this.ports.store.approvePricing(staffId,checkedId(id)); }

  async priceCatalogue(scope:string, input:{basis:'CUSTOMER_PRICE';convertedAed:string}) {
    if (input.basis !== 'CUSTOMER_PRICE') throw new RemittanceError(400,'INVALID_PRICING_BASIS');
    const approval=await this.ports.store.currentPricing('CATALOGUE',scope);
    if (!approval?.approved || approval.policy.kind !== 'CATALOGUE') throw new RemittanceError(503,'PRICING_UNAVAILABLE');
    return {...calculateCatalogueSellingPrice(input.convertedAed,approval.policy),policyId:approval.id,policyVersion:approval.version};
  }
}

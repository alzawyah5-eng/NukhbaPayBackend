import type { PricingPolicy } from '../../../domain/src/transfer-pricing.js';

export const paymentMethods = ['CASH', 'CARD', 'QR'] as const;
export type PaymentMethod = typeof paymentMethods[number];
export type TransferState = 'AWAITING_PAYMENT' | 'PAYMENT_FAILED' | 'SUBMITTING' | 'PROCESSING' |
  'COMPLETED' | 'FAILED' | 'REVIEW_REQUIRED';

export interface EmiratesIdentity {
  emiratesId: string;
  legalName: string;
  subject: string;
  assurance: 'SOP2' | 'SOP3';
  email?: string;
  mobile?: string;
  nationality?: string;
}

export interface VerificationProvider {
  readonly origins: readonly string[];
  authorizationUrl(state: string): string;
  exchange(code: string): Promise<EmiratesIdentity | null>;
}

export interface Corridor {
  id: string;
  destinationCountry: string;
  sendCurrency: string;
  receiveCurrency: string;
  payoutMethod: string;
}

export interface RecipientInput { name: string; routingCode: string; accountNumber: string }

export interface ProviderQuote {
  reference: string;
  sendAmount: string;
  sendCurrency: string;
  fee: string;
  receiveAmount: string;
  receiveCurrency: string;
  expiresAt: string;
}

export type PayoutState = 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface RemittanceProvider {
  /** Resolve partner onboarding and screening before returning an eligible supplier rate. */
  supplierRate(identity: EmiratesIdentity, corridor: Corridor, recipient: RecipientInput, send: string):
    Promise<{ reference:string; rate:string }>;
  /** Confirm the exact customer payout and expiry against the supplier quote. */
  quote(reference:string, payout:string, fee:string): Promise<ProviderQuote>;
  /** The partner must accept a durable client reference for idempotency and subsequent status lookup. */
  submit(quoteReference: string, transferId: string, fundingReference: string): Promise<PayoutState>;
  status(transferId: string): Promise<PayoutState | null>;
}

export interface PaymentRequest { transferId: string; method: PaymentMethod; amount: string; currency: string }
export type PaymentEvidence =
  | { state: 'PENDING' | 'FAILED' }
  | { state: 'CONFIRMED'; transferId: string; reference: string; amount: string; currency: string };

export interface FundingProvider {
  readonly origins: readonly string[];
  /** Start idempotently. No cash/card details or browser-supplied payment results are accepted. */
  begin(request: PaymentRequest): Promise<{ url?: string }>;
  status(request: PaymentRequest): Promise<PaymentEvidence>;
}

export interface CustomerSession {
  attemptId: string;
  customerId: string | null;
  expiresAt: string;
}

export interface CustomerEvidence {
  customerId: string;
  identityKey: string;
  encryptedIdentity: string;
}

export interface StoredQuote extends ProviderQuote {
  id: string;
  customerId: string;
  corridorId: string;
  totalAmount: string;
  pricingPolicyId: string;
  supplierRate: string;
  customerRate: string;
  grossProfitAed: string;
}

export interface PricingRevision {
  id: string;
  scope: string;
  version: number;
  policy: PricingPolicy;
  approved: boolean;
}
export interface PricingWorkspace {
  revisions: PricingRevision[];
  canPropose: boolean;
  canApprove: boolean;
}
export interface ProviderResponseEvidence {
  id: string;
  operation: 'QUOTE'|'PAYOUT_ROUTES'|'TRANSFER_STATUS'|'LIST_TRANSFERS';
  httpStatus: number;
  ciphertext: string;
}

export interface StoredTransfer {
  id: string;
  quoteId: string;
  state: TransferState;
  paymentMethod: PaymentMethod;
  sendAmount: string;
  sendCurrency: string;
  fee: string;
  totalAmount: string;
  receiveAmount: string;
  receiveCurrency: string;
  updatedAt: string;
}

export interface RemittanceStore {
  createSession(sessionKey: string, session: CustomerSession): Promise<void>;
  getSession(sessionKey: string): Promise<CustomerSession | null>;
  closeSession(sessionKey: string): Promise<void>;
  claimVerification(sessionKey: string, attemptId: string): Promise<boolean>;
  completeVerification(sessionKey: string, evidence: CustomerEvidence): Promise<boolean>;
  getEvidence(sessionKey: string): Promise<CustomerEvidence | null>;
  saveQuote(sessionKey: string, quote: StoredQuote): Promise<boolean>;
  reserveTransfer(sessionKey: string, quoteId: string, method: PaymentMethod, transferId: string): Promise<
    { transfer: StoredTransfer; canStartPayment: boolean } | null>;
  findTransfer(sessionKey: string, transferId: string): Promise<StoredTransfer | null>;
  recordFunding(sessionKey: string, transferId: string, reference: string, executionAllowed:boolean): Promise<
    { transfer: StoredTransfer; quoteReference: string; canSubmit: boolean } | null>;
  updateTransfer(sessionKey: string, transferId: string, state: PayoutState | 'PAYMENT_FAILED' | 'REVIEW_REQUIRED'):
    Promise<StoredTransfer | null>;
  staffCanRead(staffId: string): Promise<boolean>;
  staffTransfers(staffId: string): Promise<StoredTransfer[] | null>;
  currentPricing(kind: PricingPolicy['kind'], scope: string): Promise<PricingRevision | null>;
  staffPricing(staffId: string): Promise<PricingWorkspace | null>;
  proposePricing(staffId: string, id:string, scope:string, policy:PricingPolicy): Promise<PricingRevision | null>;
  approvePricing(staffId: string, id:string): Promise<boolean>;
  retainProviderResponse(evidence: ProviderResponseEvidence): Promise<void>;
}

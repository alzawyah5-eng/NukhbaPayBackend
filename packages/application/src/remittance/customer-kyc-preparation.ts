/** Internal preparation contracts, not UAE PASS APIs or a compliance approval engine. */
export const customerDocumentFields = ['dateOfBirth', 'idIssueDate', 'idExpiryDate', 'residentialAddress'] as const;
export type CustomerDocumentField = typeof customerDocumentFields[number];
export type EvidenceSource = 'SYNTHETIC_FIXTURE' | 'DOCUMENT_PROVIDER';

interface BoundEvidence {
  /** Opaque customer binding supplied by the server; never a raw Emirates ID. */
  subjectBinding: string;
  reference: string;
  observedAt: string;
  validUntil: string;
}
export interface CustomerIdentityObservation extends BoundEvidence {
  assurance: 'SOP2' | 'SOP3';
}
export interface CustomerConsentObservation extends BoundEvidence {
  purpose: 'REMITTANCE_KYC_PREPARATION';
  withdrawn: boolean;
}
export interface CustomerDocumentObservation extends BoundEvidence {
  source: EvidenceSource;
  state: 'PENDING' | 'VERIFIED' | 'REJECTED';
  dateOfBirth: string | null;
  idIssueDate: string | null;
  idExpiryDate: string | null;
}
export interface CustomerAddressObservation extends BoundEvidence {
  source: EvidenceSource | 'CUSTOMER_DECLARATION';
  state: 'DECLARED' | 'VERIFIED' | 'REJECTED';
  countryCode: string | null;
  city: string | null;
  addressLine: string | null;
}
export interface CustomerScreeningObservation extends BoundEvidence {
  source: EvidenceSource;
  state: 'PENDING' | 'CLEAR' | 'REVIEW_REQUIRED' | 'REJECTED';
}
export interface CustomerKycPreparationInput {
  identity: CustomerIdentityObservation | null;
  consent: CustomerConsentObservation | null;
  documents: CustomerDocumentObservation | null;
  address: CustomerAddressObservation | null;
  screening: CustomerScreeningObservation | null;
}

/** A future documented provider adapter may implement this port. No transport is defined here. */
export interface CustomerDocumentVerificationPort {
  verify(request: { subjectBinding: string; consentReference: string; evidenceReference: string }): Promise<CustomerDocumentObservation>;
}
export interface CustomerScreeningPort {
  screen(request: { subjectBinding: string; consentReference: string; evidenceReference: string }): Promise<CustomerScreeningObservation>;
}

export type KycPreparationBlocker = 'IDENTITY_REQUIRED' | 'CONSENT_REQUIRED' | 'EVIDENCE_BINDING_MISMATCH' |
  'DOCUMENTS_REQUIRED' | 'INVALID_DOCUMENT_DATES' | 'ID_EXPIRED' | 'ADDRESS_REQUIRED' |
  'SCREENING_REQUIRED' | 'SCREENING_REVIEW_REQUIRED' | 'EVIDENCE_REJECTED';

export interface CustomerKycPreparationSummary {
  state: 'PENDING' | 'REVIEW_REQUIRED' | 'REJECTED' | 'READY_FOR_COMPLIANCE_REVIEW';
  blockers: KycPreparationBlocker[];
  missingFields: CustomerDocumentField[];
  syntheticEvidence: boolean;
  complianceApproval: 'NOT_IMPLEMENTED';
  documentSharing: 'NOT_CONFIGURED';
  kycApproved: false;
  executionEnabled: false;
}

export function emptyCustomerDocumentFields(): Record<CustomerDocumentField, null> {
  return { dateOfBirth: null, idIssueDate: null, idExpiryDate: null, residentialAddress: null };
}

function canonicalInstant(value: string): number {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}
function fresh(evidence: BoundEvidence, now: number): boolean {
  return /^[a-f0-9]{64}$/.test(evidence.subjectBinding) && /^[A-Za-z0-9_-]{8,128}$/.test(evidence.reference) &&
    canonicalInstant(evidence.observedAt) <= now && canonicalInstant(evidence.validUntil) > now &&
    canonicalInstant(evidence.validUntil) > canonicalInstant(evidence.observedAt);
}
function calendarDate(value: string | null): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}
function text(value: string | null, max: number): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value);
}
const providerSource = (source: unknown) => source === 'SYNTHETIC_FIXTURE' || source === 'DOCUMENT_PROVIDER';

/** Evaluates readiness only. Returns no identity values and can never authorize money movement. */
export function assessCustomerKycPreparation(input: CustomerKycPreparationInput, now: Date): CustomerKycPreparationSummary {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid KYC preparation time');
  const blockers: KycPreparationBlocker[] = [];
  const { identity, consent, documents, address, screening } = input;
  const today = now.toISOString().slice(0, 10);
  const missingFields: CustomerDocumentField[] = [];
  const bound = (evidence: BoundEvidence) => evidence.subjectBinding === identity?.subjectBinding;
  const current = (evidence: BoundEvidence) => bound(evidence) && fresh(evidence, now.getTime());
  if (!identity || !['SOP2', 'SOP3'].includes(identity.assurance) || !fresh(identity, now.getTime())) {
    blockers.push('IDENTITY_REQUIRED');
  }
  if (!consent || !current(consent) || consent.withdrawn !== false || consent.purpose !== 'REMITTANCE_KYC_PREPARATION') {
    blockers.push('CONSENT_REQUIRED');
  }
  if ([consent, documents, address, screening].some(evidence => evidence && !bound(evidence))) {
    blockers.push('EVIDENCE_BINDING_MISMATCH');
  }
  if (documents?.state === 'REJECTED' || address?.state === 'REJECTED' || screening?.state === 'REJECTED') {
    blockers.push('EVIDENCE_REJECTED');
  }
  for (const field of ['dateOfBirth', 'idIssueDate', 'idExpiryDate'] as const) {
    if (!documents?.[field]) missingFields.push(field);
  }
  if (!documents || documents.state !== 'VERIFIED' || !providerSource(documents.source) || !current(documents) ||
      missingFields.length > 0) blockers.push('DOCUMENTS_REQUIRED');
  if (documents && missingFields.length === 0) {
    const birth = calendarDate(documents.dateOfBirth), issue = calendarDate(documents.idIssueDate), expiry = calendarDate(documents.idExpiryDate);
    if (!birth || !issue || !expiry || birth > issue || issue > today || issue >= expiry) {
      blockers.push('INVALID_DOCUMENT_DATES');
    } else if (expiry <= today) blockers.push('ID_EXPIRED');
  }
  if (!address || !text(address.addressLine, 240) || !text(address.city, 100) ||
      typeof address.countryCode !== 'string' || !/^[A-Z]{2}$/.test(address.countryCode)) missingFields.push('residentialAddress');
  if (!address || address.state !== 'VERIFIED' || !providerSource(address.source) || !current(address) ||
      missingFields.includes('residentialAddress')) blockers.push('ADDRESS_REQUIRED');
  if (!screening || !current(screening) || !providerSource(screening.source) ||
      !['CLEAR', 'REVIEW_REQUIRED', 'REJECTED'].includes(screening.state)) blockers.push('SCREENING_REQUIRED');
  if (screening?.state === 'REVIEW_REQUIRED') blockers.push('SCREENING_REVIEW_REQUIRED');
  const state = blockers.includes('EVIDENCE_REJECTED') ? 'REJECTED' :
    blockers.includes('EVIDENCE_BINDING_MISMATCH') || blockers.includes('SCREENING_REVIEW_REQUIRED') ? 'REVIEW_REQUIRED' :
    blockers.length > 0 ? 'PENDING' : 'READY_FOR_COMPLIANCE_REVIEW';
  return {
    state, blockers, missingFields,
    syntheticEvidence: [documents, address, screening].some(evidence => evidence?.source === 'SYNTHETIC_FIXTURE'),
    complianceApproval: 'NOT_IMPLEMENTED' as const,
    documentSharing: 'NOT_CONFIGURED' as const,
    kycApproved: false as const,
    executionEnabled: false as const,
  };
}

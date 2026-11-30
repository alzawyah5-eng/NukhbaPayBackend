import { emptyCustomerDocumentFields } from '@nukhbapay/application';

/** Standard authentication cannot supply these fields. No document API is assumed. */
export function pendingCustomerDocumentVerification() {
  return {
    state: 'PENDING' as const,
    ...emptyCustomerDocumentFields(),
    documentSharing: 'NOT_CONFIGURED' as const,
    kycApproved: false as const,
  };
}

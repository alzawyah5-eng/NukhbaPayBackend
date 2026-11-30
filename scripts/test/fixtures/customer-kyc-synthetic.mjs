// Explicit synthetic evidence for offline demonstrations only; never mounted by a server.
export const simulationTime = '2026-11-30T10:00:00.000Z';
export function syntheticKycInput() {
  const common={subjectBinding:'a'.repeat(64),reference:'synthetic_evidence',
    observedAt:'2026-11-30T09:00:00.000Z',validUntil:'2026-12-01T09:00:00.000Z'};
  return {
    identity:{...common,assurance:'SOP3'},
    consent:{...common,purpose:'REMITTANCE_KYC_PREPARATION',withdrawn:false},
    documents:{...common,source:'SYNTHETIC_FIXTURE',state:'VERIFIED',dateOfBirth:'1990-01-01',
      idIssueDate:'2020-01-01',idExpiryDate:'2030-01-01'},
    address:{...common,source:'SYNTHETIC_FIXTURE',state:'VERIFIED',countryCode:'AE',
      city:'SYNTHETIC TEST CITY',addressLine:'SYNTHETIC ADDRESS - NOT A REAL RESIDENCE'},
    screening:{...common,source:'SYNTHETIC_FIXTURE',state:'CLEAR'},
  };
}

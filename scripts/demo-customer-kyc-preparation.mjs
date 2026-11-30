import { assessCustomerKycPreparation } from '../packages/application/src/remittance/customer-kyc-preparation.ts';
import { syntheticKycInput, simulationTime } from './test/fixtures/customer-kyc-synthetic.mjs';

// Offline only: no network, database, credentials, identity persistence or execution adapters.
const ready=syntheticKycInput();
const identityOnly={...ready,consent:null,documents:null,address:null,screening:null};
const declaredAddress=structuredClone(ready);
declaredAddress.address.source='CUSTOMER_DECLARATION';declaredAddress.address.state='DECLARED';
const expired=structuredClone(ready);expired.documents.idExpiryDate='2026-11-29';
const review=structuredClone(ready);review.screening.state='REVIEW_REQUIRED';
const mismatch=structuredClone(ready);mismatch.documents.subjectBinding='b'.repeat(64);
const scenarios={identityOnly,declaredAddress,expiredDocument:expired,screeningReview:review,mismatchedCustomer:mismatch,completeSyntheticEvidence:ready};
console.info(JSON.stringify({mode:'OFFLINE_SYNTHETIC_ONLY',simulationTime,
  results:Object.fromEntries(Object.entries(scenarios).map(([name,input])=>[name,assessCustomerKycPreparation(input,new Date(simulationTime))])),
},null,2));

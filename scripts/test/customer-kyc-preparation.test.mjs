import assert from 'node:assert/strict';
import test from 'node:test';
import { assessCustomerKycPreparation, emptyCustomerDocumentFields } from '../../packages/application/src/remittance/customer-kyc-preparation.ts';
import { syntheticKycInput, simulationTime } from './fixtures/customer-kyc-synthetic.mjs';

const assess=input=>assessCustomerKycPreparation(input,new Date(simulationTime));
const assertDisabled=result=>{
  assert.equal(result.kycApproved,false);
  assert.equal(result.executionEnabled,false);
  assert.equal(result.complianceApproval,'NOT_IMPLEMENTED');
};
test('absent fields remain null and authentication alone leaves all other checks pending',()=>{
  assert.deepEqual(emptyCustomerDocumentFields(),{dateOfBirth:null,idIssueDate:null,idExpiryDate:null,residentialAddress:null});
  const input=syntheticKycInput();input.consent=null;input.documents=null;input.address=null;input.screening=null;
  const result=assess(input);
  assert.equal(result.state,'PENDING');assert.equal(result.missingFields.length,4);
  assert.deepEqual(result.blockers,['CONSENT_REQUIRED','DOCUMENTS_REQUIRED','ADDRESS_REQUIRED','SCREENING_REQUIRED']);
  assertDisabled(result);
});
test('complete synthetic evidence stops at compliance review and exposes no personal values or identifiers',()=>{
  const input=syntheticKycInput(), before=structuredClone(input), result=assess(input);
  assert.equal(result.state,'READY_FOR_COMPLIANCE_REVIEW');assert.equal(result.syntheticEvidence,true);
  assert.deepEqual(result.blockers,[]);assertDisabled(result);assert.deepEqual(input,before);
  for(const sensitive of [input.documents.dateOfBirth,input.address.addressLine,input.identity.subjectBinding,input.identity.reference]) {
    assert.equal(JSON.stringify(result).includes(sensitive),false);
  }
});
test('unverified, expired, future-dated or malformed identity cannot establish readiness',()=>{
  for(const patch of [{assurance:'SOP1'},{assurance:'UNKNOWN'},
    {validUntil:simulationTime},{observedAt:'2026-12-01T09:00:00.000Z'},
    {observedAt:'invalid'},{subjectBinding:'raw-emirates-id'},{reference:'invalid reference'}]) {
    const input=syntheticKycInput();Object.assign(input.identity,patch);
    const result=assess(input);assert.ok(result.blockers.includes('IDENTITY_REQUIRED'));assertDisabled(result);
  }
});
test('withdrawn, expired, missing, wrongly purposed or future-dated consent prevents readiness',()=>{
  for(const patch of [{withdrawn:true},{validUntil:simulationTime},{purpose:'UNRELATED_PURPOSE'},
    {observedAt:'2026-12-01T09:00:00.000Z'}]) {
    const input=syntheticKycInput();Object.assign(input.consent,patch);
    const result=assess(input);assert.ok(result.blockers.includes('CONSENT_REQUIRED'));assertDisabled(result);
  }
});
test('document, address, consent and screening evidence cannot be mixed between customers',()=>{
  for(const key of ['documents','address','consent','screening']) {
    const input=syntheticKycInput();input[key].subjectBinding='b'.repeat(64);
    const result=assess(input);assert.equal(result.state,'REVIEW_REQUIRED');
    assert.ok(result.blockers.includes('EVIDENCE_BINDING_MISMATCH'));assertDisabled(result);
  }
});
test('calendar dates and issue chronology are validated without guessing dates or age eligibility',()=>{
  for(const patch of [{dateOfBirth:'1990-02-30'},{dateOfBirth:'2031-01-01'},
    {idIssueDate:'2030-01-01'},{idExpiryDate:'2020-01-01'},{dateOfBirth:'01/01/1990'}]) {
    const input=syntheticKycInput();Object.assign(input.documents,patch);
    const result=assess(input);assert.ok(result.blockers.includes('INVALID_DOCUMENT_DATES'));assertDisabled(result);
  }
  const input=syntheticKycInput();input.documents.dateOfBirth=null;
  const result=assess(input);assert.ok(result.missingFields.includes('dateOfBirth'));
  assert.ok(result.blockers.includes('DOCUMENTS_REQUIRED'));assert.equal(input.documents.dateOfBirth,null);
});
test('expired identity document remains blocked even when provider labels it verified',()=>{
  for(const expiry of ['2026-11-29','2026-11-30']) {
    const input=syntheticKycInput();input.documents.idExpiryDate=expiry;
    const result=assess(input);assert.ok(result.blockers.includes('ID_EXPIRED'));assertDisabled(result);
  }
});
test('self-declared addresses are not treated as verified proof of residence',()=>{
  const input=syntheticKycInput();input.address.source='CUSTOMER_DECLARATION';input.address.state='VERIFIED';
  const result=assess(input);assert.ok(result.blockers.includes('ADDRESS_REQUIRED'));assertDisabled(result);
  input.address.addressLine=null;
  assert.ok(assess(input).missingFields.includes('residentialAddress'));
});
test('stale evidence, incomplete document verification and unknown sources fail closed',()=>{
  for(const key of ['documents','address','screening']) {
    for(const patch of [{validUntil:simulationTime},{source:'UNKNOWN'},{state:'UNRECOGNIZED'}]) {
      const input=syntheticKycInput();Object.assign(input[key],patch);
      const result=assess(input);assert.notEqual(result.state,'READY_FOR_COMPLIANCE_REVIEW');assertDisabled(result);
    }
  }
});
test('screening needs explicit current clearance and review or rejection cannot be overridden',()=>{
  for(const [state,expected] of [['PENDING','PENDING'],['REVIEW_REQUIRED','REVIEW_REQUIRED'],['REJECTED','REJECTED']]) {
    const input=syntheticKycInput();input.screening.state=state;
    const result=assess(input);assert.equal(result.state,expected);assertDisabled(result);
  }
  for(const key of ['documents','address']) {
    const input=syntheticKycInput();input[key].state='REJECTED';
    const result=assess(input);assert.equal(result.state,'REJECTED');assertDisabled(result);
  }
});
test('readiness expires and cannot be mistaken for durable approval',()=>{
  const input=syntheticKycInput();assert.equal(assess(input).state,'READY_FOR_COMPLIANCE_REVIEW');
  const result=assessCustomerKycPreparation(input,new Date('2026-12-02T10:00:00.000Z'));
  assert.equal(result.state,'PENDING');assertDisabled(result);
  assert.throws(()=>assessCustomerKycPreparation(input,new Date('invalid')),{message:'Invalid KYC preparation time'});
});
test('provider-labelled caller data still cannot grant KYC approval or execution',()=>{
  const input=syntheticKycInput();
  for(const key of ['documents','address','screening']) input[key].source='DOCUMENT_PROVIDER';
  const result=assess(input);
  assert.equal(result.state,'READY_FOR_COMPLIANCE_REVIEW');assert.equal(result.syntheticEvidence,false);
  assertDisabled(result);
});

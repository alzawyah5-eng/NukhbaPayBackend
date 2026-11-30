import { parseAcquisitionDecimal } from '../../domain/src/acquisition-cost.ts';
import { parseExactProviderJson, providerJsonNumber, readProviderText, wireNumber, withinCatalogueDeadline } from './catalogue-http.ts';
import type { FinxplorAccount } from './finxplor-catalogue.ts';

const sandbox = 'https://sandbox.finxplorconnect.com';
const path = '/api/v1/transfers';
const pairPattern = /^[A-Z]{3}\/[A-Z]{3}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const exactFields = new Set(['sourceAmount','exchangeRate','destinationAmount','transactionFee','totalClientPays',
  'previousBalance','currentBalance']);
const unavailable = () => new Error('Finxplor sandbox remittance unavailable');

function record(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  return value as Record<string,unknown>;
}

function field(value: unknown, size: number) {
  if (typeof value !== 'string' || value.length===0 || value.length>size ||
      value!==value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw unavailable();
  return value;
}

function exact(value: unknown, allowZero = false) {
  const amount = wireNumber(value) ?? (typeof value==='string' ? value : '');
  const parsed = parseAcquisitionDecimal(amount,12,12);
  if (!allowZero && parsed.coefficient===0n) throw unavailable();
  const [whole,fraction=''] = amount.split('.');
  const trimmed = fraction.replace(/0+$/,'');
  return trimmed ? whole+'.'+trimmed : whole!;
}

function natural(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw unavailable();
  return value;
}

function dateOnly(value: string) {
  const date=new Date(value+'T00:00:00.000Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==value) throw unavailable();
  return value;
}

function status(value: unknown) {
  const row=record(value), transactionId=field(row['transactionId'],128);
  if (!identifier.test(transactionId)) throw unavailable();
  const createdAt = field(row['createdAt'],40);
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(createdAt) || !Number.isFinite(Date.parse(createdAt))) throw unavailable();
  return { transactionId, providerStatus:field(row['status'],64), createdAt };
}

export class FinxplorRemittanceReadError extends Error {
  readonly httpStatus: number | undefined;
  readonly providerCode: string | undefined;
  constructor(httpStatus: number | undefined, providerCode?:string) {
    super('Finxplor sandbox remittance read unavailable');
    this.httpStatus=httpStatus;
    this.providerCode=providerCode;
  }
}

interface ReaderOptions {
  account: FinxplorAccount;
  credentialReference: string;
  getApiKey(account: FinxplorAccount, reference:string, signal:AbortSignal): Promise<string>;
  transport: typeof fetch;
  retainResponse?: (entry: { operation:'QUOTE'|'PAYOUT_ROUTES'|'TRANSFER_STATUS'|'LIST_TRANSFERS'; httpStatus:number; payload:string }) => Promise<void>;
}

export class FinxplorSandboxRemittanceReader {
  readonly #options: ReaderOptions;
  constructor(options: ReaderOptions) {
    if (!identifier.test(options.account.tenantId) || !identifier.test(options.account.providerAccountId) ||
        !/^[A-Za-z0-9_.:/-]{1,160}$/.test(options.credentialReference)) throw unavailable();
    this.#options = { ...options, account: Object.freeze({...options.account}) };
  }

  private async request(operation: Parameters<NonNullable<ReaderOptions['retainResponse']>>[0]['operation'],
    route: string, params?: URLSearchParams, body?: unknown) {
    const target=new URL(route,sandbox);
    if (params) target.search=params.toString();
    const signal=AbortSignal.timeout(8000);
    let httpStatus:number | undefined;
    let code:string | undefined;
    try {
      const key=await withinCatalogueDeadline(()=>this.#options.getApiKey(this.#options.account,this.#options.credentialReference,signal),signal);
      const response=await withinCatalogueDeadline(()=>this.#options.transport(target,{
        signal,redirect:'error',cache:'no-store',method:body===undefined?'GET':'POST',
        headers:{ accept:'application/json','x-api-key':field(key,512),...(body!==undefined && {'content-type':'application/json'}) },
        ...(body!==undefined && {body:JSON.stringify(body)}),
      }),signal);
      httpStatus=response.status;
      const payload=await readProviderText(response,signal,'application/json',unavailable);
      const envelope=record(parseExactProviderJson(payload,exactFields,unavailable));
      if (this.#options.retainResponse) await this.#options.retainResponse({operation,httpStatus,payload});
      if (response.status!==200 || envelope['success']!==true) {
        const error=envelope['error'];
        const candidate=envelope['code'] ?? (error && typeof error==='object' && (error as Record<string,unknown>)['code']);
        if (typeof candidate==='string' && /^(?:AUTH|VAL|BUS|SYS)_\d{3}$|^RATE_LIMIT_EXCEEDED$/.test(candidate)) code=candidate;
        throw unavailable();
      }
      return envelope;
    } catch { throw new FinxplorRemittanceReadError(httpStatus,code); }
  }

  async quote(currencyPair: string, amount: string) {
    if (!pairPattern.test(currencyPair)) throw unavailable();
    const requested=exact(amount);
    const [sourceCurrency,destinationCurrency]=currencyPair.split('/');
    const { data:raw } = await this.request('QUOTE',path+'/quote',undefined,{currencyPair,amount:providerJsonNumber(requested)});
    const data=record(raw), quotes=data['quotes'];
    if (data['currencyPair']!==currencyPair || data['sourceCurrency']!==sourceCurrency ||
        data['destinationCurrency']!==destinationCurrency || exact(data['sourceAmount'])!==requested ||
        !Array.isArray(quotes) || quotes.length===0 || quotes.length>50) throw unavailable();
    return { currencyPair, sourceAmount:requested, quotes:quotes.map(value=>{
      const row=record(value);
      return { deliveryMethod:field(row['deliveryMethod'],64), exchangeRate:exact(row['exchangeRate']),
        destinationAmount:exact(row['destinationAmount']) };
    }) };
  }

  async payoutRoutes(filters: {country?:string;currency?:string} = {}) {
    const params=new URLSearchParams();
    if (filters.country!==undefined) params.set('country',field(filters.country,64));
    if (filters.currency!==undefined) {
      if (!/^[A-Z]{3}$/.test(filters.currency)) throw unavailable();
      params.set('currency',filters.currency);
    }
    const response=record((await this.request('PAYOUT_ROUTES',path+'/payout-routes',params))['data']);
    const routes=response['payoutRoutes'];
    if (!Array.isArray(routes) || routes.length>500) throw unavailable();
    return routes.map(value=>{
      const row=record(value), currency=field(row['currency'],3), country=field(row['country'],64);
      if (!/^[A-Z]{3}$/.test(currency) || filters.currency && currency!==filters.currency) throw unavailable();
      const types=Object.entries(record(row['payoutTypes']));
      if (types.length>50 || types.some(([,items])=>!Array.isArray(items))) throw unavailable();
      return { country,currency,payoutTypes:types.map(([key])=>field(key,64)) };
    });
  }

  async transaction(transactionId: string) {
    if (!identifier.test(transactionId)) throw unavailable();
    const row=status(record((await this.request('TRANSFER_STATUS',path+'/'+encodeURIComponent(transactionId)))['data'])['transaction']);
    if (row.transactionId!==transactionId) throw unavailable();
    return row;
  }

  async list(filters: { page?:number;limit?:number;status?:string;startDate?:string;endDate?:string;currencyPair?:string } = {}) {
    const page=natural(filters.page??1,1,1_000_000), limit=natural(filters.limit??50,1,100);
    const params=new URLSearchParams({page:String(page),limit:String(limit)});
    if (filters.status!==undefined) params.set('status',field(filters.status,64));
    if (filters.startDate!==undefined) params.set('startDate',dateOnly(filters.startDate));
    if (filters.endDate!==undefined) params.set('endDate',dateOnly(filters.endDate));
    if (filters.startDate && filters.endDate && filters.startDate>filters.endDate) throw unavailable();
    if (filters.currencyPair!==undefined) {
      if (!pairPattern.test(filters.currencyPair)) throw unavailable();
      params.set('currencyPair',filters.currencyPair);
    }
    const response=await this.request('LIST_TRANSFERS',path,params), pagination=record(response['pagination']), data=response['data'];
    const total=natural(pagination['total'],0,Number.MAX_SAFE_INTEGER);
    const totalPages=natural(pagination['totalPages'],0,Number.MAX_SAFE_INTEGER);
    if (pagination['page']!==page || pagination['limit']!==limit ||
        totalPages!==Math.ceil(total/limit) && !(total===0 && totalPages===1) ||
        pagination['hasNextPage']!==(page<totalPages) || pagination['hasPrevPage']!==(page>1) ||
        !Array.isArray(data) || data.length!==Math.max(0,Math.min(limit,total-(page-1)*limit))) throw unavailable();
    // The list example contains no row schema. Use the documented status route for transaction detail.
    return { page,limit,total,totalPages,hasNextPage:page<totalPages,hasPrevPage:page>1,count:data.length };
  }
}

export interface FinxplorTransferSender {
  firstName:string; lastName:string; email:string; phone:string; phoneCode:string; dateOfBirth:string;
  address:string; city:string; state:string; postcode:string; country:string; countryCodeIso2:string; countryCodeIso3:string;
  idType:string; idNumber:string; idIssueDate:string; idExpiryDate:string;
}
export interface FinxplorTransferBeneficiary {
  firstName:string; lastName:string; email?:string; phone:string; phoneCode:string; accountNumber:string; bankName:string;
  branchCode?:string; address:string; city:string; state?:string; postcode?:string; country:string;
  countryCodeIso2:string; countryCodeIso3:string;
}

function projection(input: object, required: readonly string[], optional: readonly string[] = []) {
  const value=record(input);
  return Object.fromEntries([...required,...optional.filter(key=>Object.hasOwn(value,key))].map(key=>[key,field(value[key],256)]));
}

/** Build the documented request body only. Transfer execution is held outside this adapter. */
export function prepareFinxplorTransfer(request: {
  currencyPair:string; amount:string; deliveryMethod:string; remittancePurpose:string;
  sender:FinxplorTransferSender; beneficiary:FinxplorTransferBeneficiary; idempotencyKey:string;
}) {
  if (!pairPattern.test(request.currencyPair) || !identifier.test(request.idempotencyKey)) throw unavailable();
  const sender=projection(request.sender,['firstName','lastName','email','phone','phoneCode','dateOfBirth','address','city',
    'state','postcode','country','countryCodeIso2','countryCodeIso3','idType','idNumber','idIssueDate','idExpiryDate']);
  const beneficiary=projection(request.beneficiary,['firstName','lastName','phone','phoneCode','accountNumber','bankName','address',
    'city','country','countryCodeIso2','countryCodeIso3'],['email','branchCode','state','postcode']);
  dateOnly(sender['dateOfBirth']!);
  if (dateOnly(sender['idIssueDate']!) >= dateOnly(sender['idExpiryDate']!)) throw unavailable();
  for (const person of [sender,beneficiary]) {
    if (!/^[A-Z]{2}$/.test(person['countryCodeIso2']!) || !/^[A-Z]{3}$/.test(person['countryCodeIso3']!)) throw unavailable();
  }
  return JSON.stringify({currencyPair:request.currencyPair,amount:providerJsonNumber(exact(request.amount)),
    deliveryMethod:field(request.deliveryMethod,64),remittancePurpose:field(request.remittancePurpose,120),sender,beneficiary,
    idempotencyKey:request.idempotencyKey});
}

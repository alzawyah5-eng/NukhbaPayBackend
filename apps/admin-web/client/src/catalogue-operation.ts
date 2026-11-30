const jobIdPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class CatalogueOperationPending extends Error {}

// Local catalogue operations complete in the POST. Staging returns a durable job ID.
export async function readCatalogueOperation(response: Response) {
  if (!response.ok) throw new Error('Catalogue operation unavailable');
  const body = await response.json();
  if (response.status !== 202) return body;
  if (typeof body?.jobId !== 'string' || !jobIdPattern.test(body.jobId)) throw new Error('Catalogue job is invalid');
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 4000));
    const next = await fetch('/staff-api/catalogue/jobs/' + body.jobId, {
      credentials: 'same-origin', cache: 'no-store',
    });
    if (next.status === 401) throw new CatalogueOperationPending();
    if (!next.ok) throw new Error('Catalogue job unavailable');
    const job = await next.json();
    if (job?.status === 'COMPLETED' && job.result) return job.result;
    if (job?.status !== 'QUEUED' && job?.status !== 'RUNNING') throw new Error('Catalogue job failed');
  }
  throw new CatalogueOperationPending();
}

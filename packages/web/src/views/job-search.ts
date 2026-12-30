import type { JobView } from '../api/types';

type SearchableJob = Pick<JobView, 'id' | 'slug' | 'kind' | 'createdBy'>;

export function filterJobs<T extends SearchableJob>(
  jobs: T[], query: string, kindLabel: (kind: string) => string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/);
  if (!terms[0]) return jobs;
  return jobs.filter(job => {
    const fields = [job.slug, job.createdBy, job.kind, kindLabel(job.kind)].join(' ').toLowerCase();
    return terms.every(term => term.startsWith('#')
      ? term === `#${job.id}`
      : term === String(job.id) || fields.includes(term));
  });
}

import { expect, it } from 'vitest';
import { filterJobs } from '../src/views/job-search';

const jobs = [
  { id: 12, slug: 'East', createdBy: 'Alice', kind: 'upgrade' },
  { id: 123, slug: 'east-12', createdBy: 'Bob', kind: 'start' },
];
const search = (query: string) => filterJobs(jobs, query, kind => kind === 'upgrade' ? '升级' : '启动');

it('matches exact #IDs even when a site contains the same digits', () => {
  expect(search('#12')).toEqual([jobs[0]]);
  expect(search('123')).toEqual([jobs[1]]);
  expect(search('#1')).toEqual([]);
});

it('combines site, creator and localized or raw kind across fields', () => {
  expect(search(' EAST  alice 升级 ')).toEqual([jobs[0]]);
  expect(search('east START')).toEqual([jobs[1]]);
  expect(search('bob 升级')).toEqual([]);
  expect(search('  ')).toBe(jobs);
});

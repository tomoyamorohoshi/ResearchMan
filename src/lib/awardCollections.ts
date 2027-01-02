// server 専用: data/cases.json 全体を読むので client component から import しない（clientBundle.test.ts が検査）
import { cases } from './cases';
import { getAwardCollectionsFrom, type AwardCollection, type OrgKey } from './awards';

export function getAwardCollections(orgKey: OrgKey): AwardCollection[] {
  return getAwardCollectionsFrom(cases, orgKey);
}

export function getCollectionBySlug(orgKey: OrgKey, slug: string): AwardCollection | undefined {
  return getAwardCollections(orgKey).find(c => c.slug === slug);
}

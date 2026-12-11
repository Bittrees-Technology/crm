import {readFileSync} from 'node:fs';
import {digest, exact, uuid} from './work-event.mjs';

export const REVIEW_ROLE = Object.freeze({label:'index-reviewer',resource:'project:index:role:index-reviewer',workflowId:'index-correction-review-v1',workflowRevision:1});
export const CRITERIA = Object.freeze([
  {id:'exact-factual-change',statement:'Make only the exact factual change specified in the correction.',evidenceType:'exact-outcome',required:true},
  {id:'source-url',statement:'Provide a public source URL supporting the factual change.',evidenceType:'citation',required:true},
  {id:'no-unsupported-claim',statement:'Introduce no claim unsupported by the cited source.',evidenceType:'human-decision',required:true},
  {id:'correct-page-section',statement:'Apply the change to the specified page and section at the exact current content revision.',evidenceType:'source-receipt',required:true},
  {id:'publication-ready-copy',statement:'Provide publication-ready copy approved by the Index owner.',evidenceType:'human-decision',required:true}
].map(Object.freeze));

export function normalizeCorrection(value) {
  exact(value,['id','site','details','source']);
  if (!uuid(value.id) || !/^[a-z0-9-]{1,80}$/.test(value.site) || typeof value.details !== 'string' ||
      value.details.trim().length < 10 || value.details.length > 3000 || typeof value.source !== 'string' || value.source.length > 500) throw Error('Invalid correction');
  const url = new URL(value.source);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Public HTTPS citation required for pilot');
  return {...value,details:value.details.trim(),source:url.href};
}
export function readIndexTarget(siteId) {
  const sites = JSON.parse(readFileSync(new URL('../sites.json',import.meta.url)));
  const site = siteId === 'index' ? sites : sites.find(s=>s.id===siteId && s.correctionsEnabled !== false);
  if (!site) throw Error('Unknown correction target');
  // Source content + renderer: template edits invalidate the reviewed revision too.
  const template = readFileSync(new URL('../build.mjs',import.meta.url),'utf8');
  return {siteId,pageUrl:siteId==='index'?'https://index.bittrees.org/':`https://index.bittrees.org/about/${siteId}`,
    contentRevision:digest({site,template}),sectionIds:siteId==='index'?['intro']:['summary','headline','start',...site.sections.map((_,i)=>`section-${i}`)]};
}
export function defineCorrectionWorkItem({correction, target, workId, projectId, ownerId, now}) {
  correction = normalizeCorrection(correction);
  if (![workId,projectId,ownerId].every(uuid) || target.siteId !== correction.site) throw Error('Invalid source assignment');
  const at = new Date(now).toISOString();
  return {version:1,workId,revision:1,source:'index',
    sourceRef:{kind:'index-correction',id:correction.id,siteId:target.siteId,pageUrl:target.pageUrl,contentRevision:target.contentRevision,sourceUrl:correction.source},
    title:`Review Index correction: ${correction.site}`,description:correction.details,projectId,ownerId,
    requiredRole:{...REVIEW_ROLE},acceptanceCriteria:structuredClone(CRITERIA),riskClass:'external-write',reviewMode:'human',
    priority:'normal',dueAt:null,expiresAt:null,dependsOn:[],parentWorkId:null,status:'assigned',createdAt:at,updatedAt:at};
}

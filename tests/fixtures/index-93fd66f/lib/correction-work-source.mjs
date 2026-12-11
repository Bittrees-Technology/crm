import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {defineCorrectionWorkItem, normalizeCorrection, readIndexTarget, CRITERIA} from './correction-work-item.mjs';
import {digest, exact, signEnvelope, verifyHumanValidation, EVENT_DOMAIN} from './work-event.mjs';

const conflict = () => Object.assign(Error('Correction revision conflict'),{status:409});
const denied = () => Object.assign(Error('Human review required'),{status:403});

/** Fixture-only pilot. No production transport, credentials, store or publisher is selected here. */
export function createCorrectionPilot({crm, receiver, publisher, privateKey, validationTrust,
  projectId, ownerId, now=Date.now, readTarget=readIndexTarget}) {
  for (const adapter of [crm,receiver,publisher]) if (adapter?.kind !== 'fixture-only') throw Error('Fixture adapter required');
  const records = new Map();
  const get = id => {const r=records.get(id);if(!r?.work) throw Error('Unknown correction');return r;};
  const current = r => {
    if(digest(readTarget(r.correction.site))!==digest(r.target) ||
      digest(crm.readWorkItem(r.work.workId))!==digest(r.work)) throw conflict();
  };
  const revision = (r,expected) => {if(r.receiptRevision!==expected) throw conflict();};
  function receipt(r) {
    return {version:1,correctionId:r.correction.id,workId:r.work.workId,workRevision:r.work.revision,
      revision:r.receiptRevision,status:r.status,sourceRef:structuredClone(r.work.sourceRef),
      publicationOperationId:r.operationId,resultDigest:r.resultDigest};
  }
  return {
    kind:'fixture-only',
    async submit(value) {
      const correction=normalizeCorrection(value), fingerprint=digest(correction);
      let r=records.get(correction.id);
      if(r) {
        if(r.fingerprint!==fingerprint) throw conflict();
        await r.delivery; // A caller retry only reads the original delivery; never starts another request.
        return {receipt:receipt(r),statusToken:r.token};
      }
      const target=readTarget(correction.site);
      r={correction,fingerprint,target,status:'pending',receiptRevision:1,operationId:null,resultDigest:null,
        token:randomBytes(32).toString('hex'),approval:null,publicationAttempts:0};
      records.set(correction.id,r);
      r.delivery=Promise.resolve().then(async()=>{
        r.work=await crm.createWorkItem(correction.id, workId=>defineCorrectionWorkItem({correction,target,workId,projectId,ownerId,now:now()}));
        const issuedAt=now();
        const event={version:1,eventId:randomUUID(),eventType:'work.assigned',workId:r.work.workId,
          workRevision:r.work.revision,occurredAt:new Date(issuedAt).toISOString(),issuer:'https://index.bittrees.org',
          audience:'https://workflow.bittrees.org',issuedAt,expiresAt:issuedAt+24*60*60_000,
          payload:{workItem:structuredClone(r.work)}};
        event.payloadDigest=digest(event.payload);
        // Freeze the exact outbox envelope before its one fixture delivery attempt.
        r.envelope=signEnvelope('event',event,privateKey,EVENT_DOMAIN);
        const result=await receiver.receive(structuredClone(r.envelope));
        r.runId=result.runId;
      });
      try {await r.delivery;} catch {r.status='failed';throw Error('Pilot delivery held; reconcile original event');}
      return {receipt:receipt(r),statusToken:r.token};
    },
    readStatus(id,token) {
      const r=records.get(id);
      if(!r?.work || typeof token!=='string' || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(token),Buffer.from(r.token))) return null;
      return receipt(r);
    },
    async beginReview(id,{expectedRevision,sectionId,copy}) {
      const r=get(id);revision(r,expectedRevision);current(r);
      if(!['pending','rejected'].includes(r.status)) throw conflict();
      if(!r.target.sectionIds.includes(sectionId) || typeof copy!=='string' || !copy.trim() || copy.length>12000) throw Error('Invalid review proposal');
      r.work=await crm.reviseWorkItem(r.work.workId,r.work.revision,{status:'needs_review'});
      r.proposal={sourceRef:r.work.sourceRef,sectionId,copy};r.resultDigest=digest(r.proposal);
      r.evidenceDigest=digest({sourceUrl:r.correction.source,sourceRef:r.work.sourceRef});
      r.approval=null;r.status='in_review';r.receiptRevision++;
      return {receipt:receipt(r),runId:r.runId,evidenceDigest:r.evidenceDigest};
    },
    applyHumanValidation(id,{expectedRevision,envelope}) {
      const r=get(id);revision(r,expectedRevision);current(r);
      if(r.status!=='in_review') throw conflict();
      const v=verifyHumanValidation(envelope,{...validationTrust,now:now()});
      const expected={workId:r.work.workId,workRevision:r.work.revision,workflowId:r.work.requiredRole.workflowId,
        workflowRevision:r.work.requiredRole.workflowRevision,runId:r.runId,resultDigest:r.resultDigest,evidenceDigest:r.evidenceDigest};
      for(const [key,value] of Object.entries(expected)) if(v[key]!==value) throw denied();
      if(v.criteriaResults.length!==CRITERIA.length || new Set(v.criteriaResults.map(c=>c.criterionId)).size!==CRITERIA.length ||
        CRITERIA.some(c=>!v.criteriaResults.some(x=>x.criterionId===c.id)) ||
        (v.decision==='accepted' && v.criteriaResults.some(c=>!c.met))) throw denied();
      r.status=v.decision;r.approval=v.decision==='accepted'?structuredClone(envelope):null;r.receiptRevision++;
      return receipt(r);
    },
    async publishFixture(id,{expectedRevision}) {
      const r=get(id);revision(r,expectedRevision);
      if(r.status==='published') return receipt(r);
      if(r.publishing) return r.publishing;
      current(r);
      if(!['accepted','failed'].includes(r.status) || !r.approval) throw denied();
      // Recheck freshness and the exact reviewed result before every bounded attempt.
      const approval=verifyHumanValidation(r.approval,{...validationTrust,now:now()});
      if(approval.resultDigest!==r.resultDigest || approval.workRevision!==r.work.revision ||
          digest(r.proposal)!==r.resultDigest || r.publicationAttempts>=2) throw denied();
      r.operationId??=randomUUID();r.publicationAttempts++;
      r.publishing=(async()=>{
        try {
          const result=await publisher.publishFixture({operationId:r.operationId,resultDigest:r.resultDigest,proposal:structuredClone(r.proposal)});
          exact(result,['operationId','resultDigest','status']);
          if(result.operationId!==r.operationId || result.resultDigest!==r.resultDigest || result.status!=='published') throw Error('Invalid publication receipt');
          r.status='published';
        } catch {r.status='failed';}
        r.receiptRevision++;return receipt(r);
      })();
      try{return await r.publishing;}finally{r.publishing=null;}
    },
    // Test inspection only. Never exposed by either HTTP handler.
    fixtureEnvelope(id) {return structuredClone(get(id).envelope);}
  };
}

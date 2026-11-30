import { fail } from '../util.mjs';
import { newId, audit } from '../store.mjs';
import { evaluateApplication, seatUsage, requiredSeat, effectivePromiseStatus as domainPromiseStatus, termEnd, activeLearningFacts, units, unitLabels, requirementFields } from '../domain.mjs';
import { applicationView, evidenceView, ownedApplication, submitEvidence, createApplication } from './applications.mjs';
import { classForId, validateAttendanceRecord, validateExamRecord } from '../catalog.mjs';

const learningFacts = Object.freeze(['scheduled', 'assigned', 'attended', 'completed', 'absent', 'cancelled']);

export function evaluationInputs(state) {
    return {
        evidenceById: new Map(state.evidence.map(item => [item.id, item])),
        applicationsById: new Map(state.applications.map(item => [item.id, item])),
        allocations: state.allocations,
        promises: state.promises,
        plans: state.plans,
        learning: state.learning
    };
}

export function evaluationFor(state, application, now = new Date().toISOString()) {
    const inputs = evaluationInputs(state);
    return evaluateApplication({
        application,
        program: application.programSnapshot,
        evidenceById: inputs.evidenceById,
        allocations: inputs.allocations,
        applicationsById: inputs.applicationsById,
        promises: inputs.promises,
        plans: inputs.plans,
        now
    });
}

export function effectivePromiseStatus(promise, now = new Date().toISOString()) {
    return domainPromiseStatus(promise, now);
}

export function promiseView(promise, now = new Date().toISOString()) {
    if (!promise) return null;
    return {
        id: promise.id,
        applicationId: promise.applicationId,
        learner: promise.learner,
        classId: promise.classId,
        status: effectivePromiseStatus(promise, now),
        storedStatus: promise.status,
        seat: { ...promise.seat },
        validUntil: promise.validUntil,
        startedAt: promise.startedAt ?? null,
        fulfilledAt: promise.fulfilledAt ?? null,
        reviewedAt: promise.reviewedAt ?? null,
        createdAt: promise.createdAt,
        cancelledAt: promise.cancelledAt ?? null,
        preservedTraining: (promise.preservedTraining ?? []).map(item => ({ ...item })),
        notes: [...(promise.notes ?? [])]
    };
}

export function planView(plan) {
    if (!plan) return null;
    return {
        id: plan.id,
        applicationId: plan.applicationId,
        promiseId: plan.promiseId ?? null,
        status: plan.status,
        scope: { ...plan.scope },
        items: plan.items.map(item => ({ ...item })),
        seatReservations: (plan.seatReservations ?? []).map(item => ({ ...item })),
        preservedTraining: (plan.preservedTraining ?? []).map(item => ({ ...item })),
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt
    };
}

function applicationProgram(state, app) {
    return app.programSnapshot;
}

function ensureAcademic(actor) {
    if (actor.role !== 'academic') {
        fail(403, 'forbidden', '只有教务可以执行该操作');
    }
}

function ensureNotCancelled(app) {
    if (app.cancelledAt) {
        fail(409, 'application_cancelled', '申请已取消');
    }
}

function findEvidence(state, applicationId, evidenceId) {
    const evidence = state.evidence.find(item => item.id === evidenceId && item.applicationId === applicationId);
    if (!evidence) {
        fail(404, 'evidence_not_found', `凭据 ${evidenceId} 不存在`);
    }
    return evidence;
}

function ensureEvidenceIssuer(actor, evidence) {
    if (actor.role === 'academic') return;
    if (actor.role === 'academy' && evidence.payload.academy === actor.id) return;
    fail(403, 'forbidden', '原机构只能补送或撤回自己出具的证明');
}

function markPromiseForReview(state, app, reason, now) {
    if (!app.promiseId) return;
    const promise = state.promises.find(item => item.id === app.promiseId);
    if (!promise) return;
    if (promise.status === 'fulfilled') {
        promise.notes = promise.notes ?? [];
        promise.notes.push({ at: now, kind: 'recheck_after_start', reason });
        promise.reviewedAt = null;
        return;
    }
    if (promise.status === 'cancelled' || effectivePromiseStatus(promise, now) === 'lapsed') return;
    promise.status = 'review_required';
    promise.reviewedAt = null;
    promise.notes = promise.notes ?? [];
    promise.notes.push({ at: now, kind: 'evidence_corrected', reason });
}

function seatSnapshotFor(state, classRecord, now) {
    return seatUsage({ classRecord, promises: state.promises, plans: state.plans, learning: state.learning, now });
}

export function classView(state, cls, now = new Date().toISOString()) {
    return {
        id: cls.id,
        program: cls.program,
        session: cls.session,
        seats: seatSnapshotFor(state, cls, now)
    };
}

export function recordLearningFact({ state, dataset, actor, body, now = new Date().toISOString() }) {
    const learner = typeof body.learner === 'string' ? body.learner.trim() : '';
    if (!learner) fail(400, 'invalid_field', 'learner 必须是非空字符串');
    const cls = classForId(dataset, body.classId);
    const training = typeof body.training === 'string' ? body.training.trim() : '';
    if (!training) fail(400, 'invalid_field', 'training 必须是非空字符串');
    if (!learningFacts.includes(body.fact)) {
        fail(400, 'invalid_field', `fact 必须是 ${learningFacts.join(', ')} 之一`);
    }
    if (typeof body.at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.at)) {
        fail(400, 'invalid_field', 'at 必须是 YYYY-MM-DD');
    }
    if (actor.role === 'teacher' && !actor.classes.includes(cls.id)) {
        fail(403, 'forbidden', '教师只能登记自己班级的教学事实');
    }
    if (!['teacher', 'academic'].includes(actor.role)) {
        fail(403, 'forbidden', '只有教师或教务可以登记教学事实');
    }
    const app = state.applications.find(item => item.learner === learner && item.classId === cls.id && !item.cancelledAt);
    const promise = app?.promiseId
        ? state.promises.find(item => item.id === app.promiseId && item.status !== 'cancelled')
        : state.promises.find(item => item.learner === learner && item.classId === cls.id && item.status !== 'cancelled');
    if (!promise) {
        const existing = state.learning.some(item => item.learner === learner && item.classId === cls.id && activeLearningFacts.includes(item.fact));
        if (!existing) {
            const usage = seatSnapshotFor(state, cls, now);
            if (usage.free.ordinary < 1) {
                fail(409, 'seats_unavailable', '班级没有可登记的普通课位', { usage });
            }
        }
    }
    const fact = {
        id: newId(state, 'learning', 'learning'),
        learner,
        classId: cls.id,
        classRef: cls.id,
        training,
        at: body.at,
        fact: body.fact,
        recordedBy: { role: actor.role, id: actor.id },
        recordedAt: now,
        sourceLearningId: null
    };
    state.learning.push(fact);
    if (promise && ['attended', 'completed'].includes(body.fact) && promise.status !== 'fulfilled') {
        // A fulfilled promise is a committed fact: it is never downgraded by later corrections.
        promise.status = 'fulfilled';
        promise.fulfilledAt = now;
        promise.startedAt = promise.startedAt ?? now;
        promise.seat = promise.seat ?? { ordinary: 1, oral: 1 };
    }
    if (promise && promise.status === 'fulfilled') {
        promise.preservedTraining = collectPreservedTraining(state, learner, cls.id);
    }
    audit(state, actor, 'learning.record', fact.id, { classId: cls.id, learner, fact: body.fact });
    return { fact: factView(fact), class: classView(state, cls, now), promise: promiseView(promise, now) };
}

export function factView(fact) {
    return {
        id: fact.id,
        learner: fact.learner,
        classId: fact.classId,
        training: fact.training,
        at: fact.at,
        fact: fact.fact,
        recordedAt: fact.recordedAt
    };
}

export function updateLearningFact({ state, dataset, actor, factId, body, now = new Date().toISOString() }) {
    const fact = state.learning.find(item => item.id === factId);
    if (!fact) fail(404, 'learning_not_found', `教学事实 ${factId} 不存在`);
    const cls = classForId(dataset, fact.classId);
    if (actor.role === 'teacher' && !actor.classes.includes(cls.id)) {
        fail(403, 'forbidden', '教师只能更正自己班级的教学事实');
    }
    if (!['teacher', 'academic'].includes(actor.role)) {
        fail(403, 'forbidden', '只有教师或教务可以更正教学事实');
    }
    if (!learningFacts.includes(body.fact)) {
        fail(400, 'invalid_field', `fact 必须是 ${learningFacts.join(', ')} 之一`);
    }
    const before = fact.fact;
    fact.fact = body.fact;
    fact.recordedAt = now;
    fact.updatedBy = { role: actor.role, id: actor.id };
    const promise = state.promises.find(item =>
        item.learner === fact.learner &&
        item.classId === cls.id &&
        item.status !== 'cancelled'
    );
    if (promise && promise.status === 'fulfilled' && ['cancelled', 'absent'].includes(body.fact)) {
        promise.notes = promise.notes ?? [];
        promise.notes.push({ at: now, kind: 'fact_corrected', detail: `${fact.training}: ${before} -> ${body.fact}` });
        promise.preservedTraining = collectPreservedTraining(state, fact.learner, cls.id);
    }
    audit(state, actor, 'learning.update', fact.id, { before, after: body.fact });
    return { fact: factView(fact), class: classView(state, cls, now), promise: promiseView(promise, now) };
}

export function collectPreservedTraining(state, learner, classId) {
    return state.learning
        .filter(item => item.learner === learner && item.classId === classId && ['attended', 'completed'].includes(item.fact))
        .map(item => ({ training: item.training, at: item.at, fact: item.fact, learningId: item.id }));
}

export function recognizeApplication({ state, actor, applicationId, body, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    ensureNotCancelled(app);
    const course = typeof body.course === 'string' ? body.course.trim() : '';
    const term = typeof body.term === 'string' ? body.term.trim() : '';
    if (!course) fail(400, 'invalid_field', 'course 必须是非空字符串');
    if (!term) fail(400, 'invalid_field', 'term 必须是非空字符串');
    const program = applicationProgram(state, app);
    if (course !== program.fromCourse) {
        fail(409, 'course_not_accepted', `入班标准 ${program.id} 只受理 ${program.fromCourse}`);
    }
    if (term !== program.term) {
        fail(409, 'term_not_applicable', `该认可版本适用于 ${term}，与目标学期 ${program.term} 不符`);
    }
    if (!Array.isArray(body.units) || body.units.length === 0) {
        fail(400, 'invalid_field', 'units 必须是非空数组');
    }
    if (body.units.some(unit => !units.includes(unit))) {
        fail(400, 'invalid_field', `units 只能包含 ${units.join(', ')}`);
    }
    const recognizedUnits = [...new Set(body.units)];
    app.recognized = {
        course,
        term,
        units: recognizedUnits,
        decidedBy: { role: actor.role, id: actor.id },
        decidedAt: now
    };
    app.updatedAt = now;
    markPromiseForReview(state, app, 'recognition_changed', now);
    audit(state, actor, 'application.recognize', app.id, { course, term, units: recognizedUnits });
    return { application: applicationView(app), evaluation: evaluationFor(state, app, now) };
}

export function evaluate({ state, actor, applicationId, now = new Date().toISOString() }) {
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    if (actor.role === 'learner' && app.learner !== actor.id) {
        fail(403, 'forbidden', '学员只能查看自己的申请');
    }
    if (actor.role === 'teacher') {
        fail(403, 'forbidden', '教师只能通过班级查看有效到课与待办训练');
    }
    if (actor.role === 'academy') {
        const own = state.evidence.some(item => item.applicationId === app.id && item.payload.academy === actor.id);
        if (!own) fail(403, 'forbidden', '原机构只能查看与本机构证明相关的申请');
        const materials = evaluationFor(state, app, now).materialsToUpdate;
        return {
            application: applicationView(app),
            ownEvidence: state.evidence
                .filter(item => item.applicationId === app.id && item.payload.academy === actor.id)
                .map(item => ({
                    ...evidenceView(item),
                    needsUpdate: materials.some(material => material.evidenceIds.includes(item.id))
                }))
        };
    }
    const evaluation = evaluationFor(state, app, now);
    return {
        application: applicationView(app),
        evidence: state.evidence.filter(item => item.applicationId === app.id).map(evidenceView),
        evaluation
    };
}

export function allocate({ state, actor, applicationId, body, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    ensureNotCancelled(app);
    if (!app.recognized) {
        fail(409, 'recognition_required', '教务须先确认课程版本、适用学期和可折抵训练单元');
    }
    const evaluation = evaluationFor(state, app, now);
    const pool = evaluation.pools.find(item => item.key === body.groupKey || item.sessionKey === body.groupKey);
    if (!pool) {
        fail(404, 'pool_not_found', '该授课记录不在本次申请可查的凭据范围内');
    }
    const unit = body.unit;
    if (!units.includes(unit)) {
        fail(400, 'invalid_field', `unit 必须是 ${units.join(', ')} 之一`);
    }
    if (!app.recognized.units.includes(unit)) {
        fail(409, 'unit_not_recognized', `本次认可未包含${unitLabels[unit]}`);
    }
    if (pool.unit !== unit) {
        fail(409, 'unit_mismatch', `${unitLabels[unit]}只能由对应训练类别的授课记录折抵，不能用其他训练包替代`);
    }
    if (pool.conflict) {
        fail(409, 'evidence_conflict', '授课记录存在冲突，须由原授课机构更正后才能划拨');
    }
    const minutes = body.minutes;
    if (!Number.isInteger(minutes) || minutes <= 0) {
        fail(400, 'invalid_field', 'minutes 必须是正整数');
    }
    const cap = app.programSnapshot[requirementFields[unit]];
    const alreadyCredited = evaluation.credits.find(item => item.unit === unit).credited;
    const remainingCredit = Math.max(0, cap - alreadyCredited);
    if (minutes > remainingCredit) {
        fail(409, 'allocation_exceeds_contract', `${unitLabels[unit]}在本入班合同下的剩余可划拨上限为 ${remainingCredit} 分钟`, {
            cap,
            alreadyCredited,
            remainingCredit
        });
    }
    if (minutes > pool.remainingMinutes) {
        fail(409, 'allocation_exceeds_source', `该授课记录当前仅剩 ${pool.remainingMinutes} 分钟可划拨`, {
            remainingMinutes: pool.remainingMinutes
        });
    }
    // Cross-use is governed by the contract under which the record was first allocated.
    const otherAllocations = evaluationInputs(state).allocations.filter(item =>
        item.groupKey === pool.key &&
        !item.revokedAt &&
        item.applicationId !== app.id
    );
    if (otherAllocations.length > 0) {
        const targetAllows = app.programSnapshot.crossUse;
        const conflicting = otherAllocations
            .map(item => state.applications.find(other => other.id === item.applicationId))
            .filter(other => other && other.programSnapshot.crossUse === false);
        if (!targetAllows || conflicting.length > 0) {
            fail(409, 'cross_use_forbidden', '按原先入班合同，该授课记录不可用于另一门课', {
                targetCrossUse: targetAllows,
                lockedByApplications: conflicting.map(other => other.id)
            });
        }
    }
    const allocation = {
        id: newId(state, 'allocation', 'allocation'),
        applicationId: app.id,
        groupKey: pool.key,
        learner: app.learner,
        sessionKey: pool.sessionKey,
        taughtBy: pool.taughtBy,
        unit,
        minutes,
        createdAt: now
    };
    state.allocations.push(allocation);
    app.updatedAt = now;
    markPromiseForReview(state, app, 'allocation_changed', now);
    audit(state, actor, 'allocation.create', allocation.id, { applicationId: app.id, minutes, unit });
    const after = evaluationFor(state, app, now);
    return { allocation, evaluation: after };
}

export function revokeAllocation({ state, actor, applicationId, allocationId, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    const allocation = state.allocations.find(item => item.id === allocationId && item.applicationId === app.id);
    if (!allocation) fail(404, 'allocation_not_found', `划拨 ${allocationId} 不存在`);
    if (allocation.revokedAt) fail(409, 'allocation_revoked', '划拨已撤回');
    allocation.revokedAt = now;
    app.updatedAt = now;
    markPromiseForReview(state, app, 'allocation_changed', now);
    audit(state, actor, 'allocation.revoke', allocation.id, { applicationId: app.id });
    return { evaluation: evaluationFor(state, app, now) };
}

function normaliseSeat(seat) {
    const ordinary = seat?.ordinary ?? 0;
    const oral = seat?.oral ?? 0;
    if (!Number.isInteger(ordinary) || ordinary < 0 || !Number.isInteger(oral) || oral < 0) {
        fail(400, 'invalid_field', 'seat.ordinary 和 seat.oral 必须是非负整数');
    }
    if (ordinary > 1 || oral > 1) {
        fail(400, 'invalid_field', '单个学员只能占一个普通课位和一个口语辅导位');
    }
    return { ordinary, oral };
}

export function createPromise({ state, dataset, actor, applicationId, body = {}, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    ensureNotCancelled(app);
    if (app.promiseId) {
        const current = state.promises.find(item => item.id === app.promiseId);
        if (current && !['cancelled', 'lapsed'].includes(effectivePromiseStatus(current, now))) {
            fail(409, 'promise_exists', '该申请已有有效升班承诺');
        }
    }
    const evaluation = evaluationFor(state, app, now);
    if (!evaluation.eligible) {
        fail(409, 'prerequisites_not_met', '先修结果尚未满足，不能给出升班承诺', {
            deficiencies: evaluation.deficiencies,
            status: evaluation.status
        });
    }
    const cls = classForId(dataset, app.classId);
    if (cls.program !== app.programId) {
        fail(409, 'class_program_mismatch', '目标班级与申请的入班标准不一致');
    }
    const requested = normaliseSeat(body.seat, { allowZero: true });
    const need = requiredSeat({ learner: app.learner, classId: cls.id, learning: state.learning });
    const seat = {
        ordinary: need.ordinary,
        oral: 1
    };
    if ((body.seat?.ordinary !== undefined && requested.ordinary !== seat.ordinary) ||
        (body.seat?.oral !== undefined && requested.oral !== seat.oral)) {
        fail(400, 'invalid_field', '承诺必须给出所需的普通课位与口语辅导位组合', {
            required: seat
        });
    }
    const usage = seatSnapshotFor(state, cls, now);
    const existing = usage.holders.find(holder => holder.learner === app.learner);
    const additionallyOrdinary = Math.max(0, seat.ordinary - (existing?.ordinary ?? 0));
    const additionallyOral = Math.max(0, seat.oral - (existing?.oral ?? 0));
    if (usage.free.ordinary < additionallyOrdinary || usage.free.oral < additionallyOral) {
        fail(409, 'seats_unavailable', '目标班无法兑现所需的口语辅导与普通课位组合', {
            required: seat,
            usage
        });
    }
    const promise = {
        id: newId(state, 'promise', 'promise'),
        applicationId: app.id,
        learner: app.learner,
        classId: cls.id,
        status: 'promised',
        seat,
        validUntil: termEnd(app.programSnapshot.term, new Date(now)),
        createdAt: now,
        fulfilledAt: null,
        startedAt: null,
        preservedTraining: need.alreadySeated ? collectPreservedTraining(state, app.learner, cls.id) : [],
        notes: []
    };
    state.promises.push(promise);
    app.promiseId = promise.id;
    app.updatedAt = now;
    audit(state, actor, 'promise.create', promise.id, { applicationId: app.id, seat, seats: usage });
    return {
        promise: promiseView(promise, now),
        seats: seatSnapshotFor(state, cls, now),
        evaluation: evaluationFor(state, app, now)
    };
}

export function reviewPromise({ state, dataset, actor, applicationId, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    const promise = app.promiseId ? state.promises.find(item => item.id === app.promiseId) : null;
    if (!promise) fail(404, 'promise_not_found', '该申请没有升班承诺');
    if (promise.status === 'cancelled') fail(409, 'promise_cancelled', '承诺已取消');
    const evaluation = evaluationFor(state, app, now);
    const cls = classForId(dataset, promise.classId);
    const started = promise.status === 'fulfilled' ||
        state.learning.some(item => item.learner === app.learner && item.classId === cls.id && item.fact === 'completed');
    if (evaluation.eligible) {
        if (!started) {
            promise.status = 'promised';
        }
        promise.reviewedAt = now;
        promise.notes = promise.notes ?? [];
        promise.notes.push({ at: now, kind: 'review_satisfied' });
    } else {
        if (started) {
            promise.status = 'fulfilled';
        } else {
            promise.status = 'review_required';
        }
        promise.reviewedAt = now;
        promise.preservedTraining = collectPreservedTraining(state, app.learner, cls.id);
        promise.notes = promise.notes ?? [];
        promise.notes.push({ at: now, kind: 'review_deficient', deficiencies: evaluation.deficiencies });
    }
    audit(state, actor, 'promise.review', promise.id, {
        status: promise.status,
        deficiencies: evaluation.deficiencies
    });
    return {
        promise: promiseView(promise, now),
        evaluation: evaluationFor(state, app, now),
        seats: seatSnapshotFor(state, cls, now)
    };
}

export function closeApplication({ state, actor, applicationId, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    if (app.closedAt) fail(409, 'application_closed', '申请已结束');
    const promise = app.promiseId ? state.promises.find(item => item.id === app.promiseId) : null;
    if (promise && !['cancelled', 'lapsed'].includes(effectivePromiseStatus(promise, now))) {
        fail(409, 'promise_active', '仍有未结束的升班承诺，不能结束申请');
    }
    app.closedAt = now;
    app.updatedAt = now;
    audit(state, actor, 'application.close', app.id);
    return { application: applicationView(app) };
}

export function cancelPromise({ state, dataset, actor, applicationId, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    const promise = app.promiseId ? state.promises.find(item => item.id === app.promiseId) : null;
    if (!promise) fail(404, 'promise_not_found', '该申请没有升班承诺');
    if (promise.status === 'fulfilled') {
        fail(409, 'promise_fulfilled', '已兑现并开始上课的承诺不能当作未发生');
    }
    const started = state.learning.some(item =>
        item.learner === app.learner && item.classId === promise.classId && ['attended', 'completed'].includes(item.fact)
    );
    if (started) {
        fail(409, 'promise_started', '学员已开始上课，不能取消承诺');
    }
    promise.status = 'cancelled';
    promise.cancelledAt = now;
    app.updatedAt = now;
    audit(state, actor, 'promise.cancel', promise.id, { applicationId: app.id });
    const cls = classForId(dataset, promise.classId);
    return { promise: promiseView(promise, now), seats: seatSnapshotFor(state, cls, now) };
}

export function createSupplementPlan({ state, dataset, actor, applicationId, body = {}, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    ensureNotCancelled(app);
    const evaluation = evaluationFor(state, app, now);
    if (evaluation.eligible) {
        fail(409, 'no_supplement_required', '当前先修结果已满足，无需补学计划');
    }
    const cls = classForId(dataset, app.classId);
    const missingTraining = evaluation.deficiencies
        .filter(item => item.kind === 'training')
        .map(item => ({
            unit: item.unit,
            shortMinutes: item.shortMinutes,
            source: body.supplement?.[item.unit]?.source ?? 'target_academy',
            training: body.supplement?.[item.unit]?.training ?? null,
            at: body.supplement?.[item.unit]?.at ?? null
        }));
    if (body.supplement && typeof body.supplement !== 'object') {
        fail(400, 'invalid_field', 'supplement 必须是按训练单元给出的对象');
    }
    for (const unit of Object.keys(body.supplement ?? {})) {
        if (!units.includes(unit)) fail(400, 'invalid_field', `supplement 的键只能是 ${units.join(', ')}`);
    }
    const missingExam = evaluation.deficiencies.find(item => item.kind === 'exam');
    const items = [];
    for (const missing of missingTraining) {
        items.push({
            id: newId(state, 'planItem', 'plan-item'),
            kind: 'supplement_training',
            unit: missing.unit,
            minutes: missing.shortMinutes,
            source: missing.source,
            training: missing.training,
            at: missing.at
        });
        items.push({
            id: newId(state, 'planItem', 'plan-item'),
            kind: 'defer_training',
            unit: missing.unit,
            scope: body.defer?.[missing.unit] ?? 'until_supplement_completed',
            detail: body.defer?.[missing.unit] ? undefined : `在补齐 ${missing.shortMinutes} 分钟${unitLabels[missing.unit]}前暂缓该单元后续训练`
        });
    }
    if (missingExam) {
        items.push({
            id: newId(state, 'planItem', 'plan-item'),
            kind: 'supplement_exam',
            skill: missingExam.skill,
            score: missingExam.required,
            source: body.exam?.source ?? 'target_academy',
            at: body.exam?.at ?? null
        });
    }
    const preserved = collectPreservedTraining(state, app.learner, cls.id);
    for (const training of preserved) {
        items.push({
            id: newId(state, 'planItem', 'plan-item'),
            kind: 'retain_completed',
            training: training.training,
            at: training.at,
            learningId: training.learningId
        });
    }
    const reservations = [];
    const seatRequest = body.seatReservations ?? [];
    if (!Array.isArray(seatRequest)) {
        fail(400, 'invalid_field', 'seatReservations 必须是数组');
    }
    const usage = seatSnapshotFor(state, cls, now);
    let extraOrdinary = 0;
    let extraOral = 0;
    for (const item of seatRequest) {
        if (item.classId !== undefined && item.classId !== cls.id) {
            fail(409, 'seat_class_mismatch', '补学计划只能使用本申请的目标班级课位');
        }
        const seat = normaliseSeat(item);
        extraOrdinary += seat.ordinary;
        extraOral += seat.oral;
    }
    if (extraOrdinary > usage.free.ordinary || extraOral > usage.free.oral) {
        fail(409, 'seats_unavailable', '补学计划所需组合超过真实剩余席位', {
            required: { ordinary: extraOrdinary, oral: extraOral },
            usage
        });
    }
    if (extraOrdinary + extraOral > 0) {
        reservations.push({
            id: newId(state, 'planItem', 'reservation'),
            classId: cls.id,
            learner: app.learner,
            ordinary: extraOrdinary,
            oral: extraOral,
            status: 'reserved',
            createdAt: now
        });
    }
    const plan = {
        id: newId(state, 'plan', 'plan'),
        applicationId: app.id,
        promiseId: app.promiseId ?? null,
        status: 'active',
        scope: {
            learner: app.learner,
            classId: cls.id,
            programId: app.programId,
            started: preserved.length > 0,
            deficiencies: evaluation.deficiencies,
            preserveCompleted: true
        },
        items,
        seatReservations: reservations,
        preservedTraining: preserved,
        createdAt: now,
        updatedAt: now
    };
    state.plans.push(plan);
    audit(state, actor, 'plan.create', plan.id, { applicationId: app.id, items: items.map(item => item.kind) });
    return { plan: planView(plan), evaluation: evaluationFor(state, app, now), seats: seatSnapshotFor(state, cls, now) };
}

export function updatePlanStatus({ state, actor, planId, status, now = new Date().toISOString() }) {
    ensureAcademic(actor);
    const plan = state.plans.find(item => item.id === planId);
    if (!plan) fail(404, 'plan_not_found', `补学计划 ${planId} 不存在`);
    if (!['active', 'completed', 'cancelled'].includes(status)) {
        fail(400, 'invalid_field', 'status 必须是 active, completed, cancelled 之一');
    }
    plan.status = status;
    plan.updatedAt = now;
    if (status === 'cancelled') {
        for (const reservation of plan.seatReservations ?? []) {
            reservation.status = 'cancelled';
        }
    }
    audit(state, actor, 'plan.status', plan.id, { status });
    return { plan: planView(plan) };
}

export function notices({ state, actor, applicationId, now = new Date().toISOString() }) {
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    if (actor.role === 'learner' && app.learner !== actor.id) {
        fail(403, 'forbidden', '学员只能查看自己的通知');
    }
    if (actor.role === 'academy') {
        const own = state.evidence.some(item => item.applicationId === app.id && item.payload.academy === actor.id);
        if (!own) fail(403, 'forbidden', '原机构只能查看与本机构证明相关的通知');
        const evaluation = evaluationFor(state, app, now);
        const relevant = evaluation.materialsToUpdate.filter(material =>
            material.evidenceIds.some(id => {
                const evidence = state.evidence.find(item => item.id === id);
                return evidence?.payload.academy === actor.id;
            })
        );
        return {
            notices: relevant.map(material => ({
                kind: 'material_update_required',
                message: `请更新 ${material.sessionKey} 的证明以与授课事实一致`,
                requiredMaterials: [material]
            }))
        };
    }
    const evaluation = evaluationFor(state, app, now);
    return {
        notices: evaluation.notices,
        status: evaluation.status,
        validUntil: evaluation.promise?.validUntil ?? null,
        materialsToUpdate: evaluation.materialsToUpdate,
        deficiencies: evaluation.deficiencies
    };
}

export function classRoster({ state, dataset, actor, classId, learner, now = new Date().toISOString() }) {
    const cls = classForId(dataset, classId);
    if (actor.role === 'teacher' && !actor.classes.includes(cls.id)) {
        fail(403, 'forbidden', '教师只能查看自己班级');
    }
    if (!['teacher', 'academic'].includes(actor.role)) {
        fail(403, 'forbidden', '只有教师或教务可以查看班级');
    }
    const roster = [...new Set([
        ...dataset.learning.filter(item => item.class === cls.id).map(item => item.learner),
        ...state.learning.filter(item => item.classId === cls.id).map(item => item.learner),
        ...state.promises.filter(item => item.classId === cls.id && item.status !== 'cancelled').map(item => item.learner)
    ])];
    if (learner && !roster.includes(learner)) {
        // A promised learner without a fact yet is still part of the class plan.
        const promised = state.promises.some(item => item.learner === learner && item.classId === cls.id && item.status !== 'cancelled');
        if (!promised) fail(404, 'learner_not_in_class', `${learner} 不在该班级`);
        roster.push(learner);
    }
    const selected = learner ? [learner] : roster;
    return {
        class: classView(state, cls, now),
        learners: selected.map(id => {
            const trail = [
                ...dataset.learning
                    .filter(item => item.class === cls.id && item.learner === id)
                    .map(item => ({
                        id: item.id,
                        learner: item.learner,
                        classId: item.class,
                        training: item.training,
                        at: item.at,
                        fact: item.fact
                    })),
                ...state.learning.filter(item => item.classId === cls.id && item.learner === id)
            ];
            return {
                learner: id,
                validAttendance: trail
                    .filter(item => ['attended', 'completed'].includes(item.fact))
                    .map(factView),
                pendingTraining: trail
                    .filter(item => ['scheduled', 'assigned'].includes(item.fact))
                    .map(factView),
                otherFacts: trail
                    .filter(item => ['absent', 'cancelled'].includes(item.fact))
                    .map(factView)
            };
        })
    };
}

export function classSeats({ state, dataset, actor, classId, now = new Date().toISOString() }) {
    const cls = classForId(dataset, classId);
    if (actor.role === 'teacher' && !actor.classes.includes(cls.id)) {
        fail(403, 'forbidden', '教师只能查看自己班级');
    }
    if (actor.role !== 'academic') {
        fail(403, 'forbidden', '只有教务可以查看完整席位登记');
    }
    return { class: classView(state, cls, now) };
}

export function withdrawEvidence({ state, actor, applicationId, evidenceId, now = new Date().toISOString() }) {
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    const evidence = findEvidence(state, applicationId, evidenceId);
    ensureEvidenceIssuer(actor, evidence);
    if (evidence.status !== 'active') {
        fail(409, 'evidence_inactive', '该凭据已不在有效状态');
    }
    evidence.status = 'withdrawn';
    evidence.withdrawnAt = now;
    evidence.withdrawnBy = { role: actor.role, id: actor.id };
    app.updatedAt = now;
    markPromiseForReview(state, app, 'evidence_withdrawn', now);
    audit(state, actor, 'evidence.withdraw', evidence.id, { applicationId });
    return { evidence: evidenceView(evidence), evaluation: evaluationFor(state, app, now) };
}

export function replaceEvidence({ state, dataset, actor, applicationId, evidenceId, body, now = new Date().toISOString() }) {
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    const evidence = findEvidence(state, applicationId, evidenceId);
    ensureEvidenceIssuer(actor, evidence);
    const replacement = body.record ?? body;
    const resolved = evidence.kind === 'attendance'
        ? resolveAttendanceRecord(dataset, replacement, 'attendance')
        : resolveExamRecord(dataset, replacement, 'exam');
    if (resolved.learner !== app.learner) {
        fail(409, 'learner_mismatch', '更正凭据的学员与申请不一致');
    }
    if (actor.role === 'academy' && resolved.academy !== actor.id) {
        fail(403, 'forbidden', '原机构只能更正自己出具的证明');
    }
    if (resolved.revision <= evidence.payload.revision) {
        fail(409, 'stale_revision', '更正后的修订号必须大于原凭据');
    }
    evidence.status = 'superseded';
    evidence.supersededAt = now;
    const next = {
        id: newId(state, 'evidence', 'evidence'),
        applicationId: app.id,
        kind: evidence.kind,
        sourceId: resolved.sourceId,
        identity: JSON.stringify([evidence.kind, resolved.sourceId, resolved.minutes ?? resolved.score, resolved.revision, now]),
        payload: { ...resolved },
        status: 'active',
        submittedBy: { role: actor.role, id: actor.id },
        submittedAt: now,
        replaces: evidence.id
    };
    state.evidence.push(next);
    app.evidenceIds.push(next.id);
    app.updatedAt = now;
    markPromiseForReview(state, app, 'evidence_replaced', now);
    audit(state, actor, 'evidence.replace', next.id, { replaces: evidence.id });
    return { evidence: evidenceView(next), evaluation: evaluationFor(state, app, now) };
}

function resolveAttendanceRecord(dataset, reference, label) {
    if (typeof reference === 'string') {
        const row = dataset.maps.attendance.get(reference);
        if (!row) fail(404, 'attendance_not_found', `课时记录 ${reference} 不存在`);
        return { ...row, sourceId: row.id };
    }
    // A correction is the issuing academy's own statement; the static source stream is
    // only a snapshot and must not override a newer submitted revision.
    const record = validateAttendanceRecord(reference, label);
    return { ...record, sourceId: record.id };
}

function resolveExamRecord(dataset, reference) {
    if (typeof reference === 'string') {
        const row = dataset.maps.exams.get(reference);
        if (!row) fail(404, 'exam_not_found', `考试记录 ${reference} 不存在`);
        return { ...row, sourceId: row.id };
    }
    const record = validateExamRecord(reference, 'exam');
    return { ...record, sourceId: record.id };
}

export function listApplications({ state, actor }) {
    if (actor.role === 'academic') {
        return state.applications.map(applicationView);
    }
    if (actor.role === 'learner') {
        return state.applications.filter(item => item.learner === actor.id).map(applicationView);
    }
    if (actor.role === 'academy') {
        const ids = new Set(state.evidence
            .filter(item => item.payload.academy === actor.id)
            .map(item => item.applicationId));
        return state.applications
            .filter(item => ids.has(item.id))
            .map(item => ({
                id: item.id,
                learner: item.learner,
                classId: item.classId,
                status: evaluationFor(state, item).status
            }));
    }
    return [];
}

export function getApplication({ state, actor, applicationId, now = new Date().toISOString() }) {
    const app = state.applications.find(item => item.id === applicationId);
    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    if (actor.role === 'academic') return applicationView(app);
    if (actor.role === 'learner') {
        ownedApplication(state, applicationId, actor);
        return applicationView(app);
    }
    if (actor.role === 'academy') {
        const own = state.evidence.some(item => item.applicationId === app.id && item.payload.academy === actor.id);
        if (!own) fail(403, 'forbidden', '原机构只能查看与本机构证明相关的申请');
        return {
            id: app.id,
            learner: app.learner,
            classId: app.classId,
            status: evaluationFor(state, app, now).status,
            ownEvidence: state.evidence
                .filter(item => item.applicationId === app.id && item.payload.academy === actor.id)
                .map(evidenceView)
        };
    }
    fail(403, 'forbidden', '教师只能通过班级查看有效到课与待办训练');
}

export { createApplication, submitEvidence, evidenceView, applicationView };

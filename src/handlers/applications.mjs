import { fail } from '../util.mjs';
import {
    attendanceFields,
    examFields,
    resolveAttendance,
    resolveExam,
    classForId,
    programForApplication,
    validateAttendanceRecord,
    validateExamRecord
} from '../catalog.mjs';
import { newId } from '../store.mjs';
import { unitForCategory } from '../domain.mjs';

const maxPayloads = 100;

function ownedApplication(state, applicationId, actor, { allowLearnerOwner = true } = {}) {
    const application = state.applications.find(item => item.id === applicationId);
    if (!application) {
        fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    }
    if (actor.role === 'learner' && allowLearnerOwner) {
        if (application.learner !== actor.id) {
            fail(403, 'forbidden', '学员只能查看自己的申请');
        }
        return application;
    }
    if (actor.role === 'academy') {
        return application;
    }
    if (actor.role !== 'academic') {
        fail(403, 'forbidden', '当前身份无权访问该申请');
    }
    return application;
}

function evidencePayloads(body) {
    const attendance = body.attendance === undefined ? [] : body.attendance;
    const exams = body.exams === undefined ? [] : body.exams;
    if (!Array.isArray(attendance) || !Array.isArray(exams)) {
        fail(400, 'invalid_body', 'attendance 和 exams 必须是数组');
    }
    if (attendance.length + exams.length === 0) {
        fail(400, 'invalid_body', '至少需要一条凭据');
    }
    if (attendance.length + exams.length > maxPayloads) {
        fail(400, 'invalid_body', `单次最多提交 ${maxPayloads} 条凭据`);
    }
    return { attendance, exams };
}

function dedupePayloads(payloads) {
    const seen = new Set();
    const unique = [];
    for (const payload of payloads) {
        const signature = JSON.stringify(payload);
        if (seen.has(signature)) continue;
        seen.add(signature);
        unique.push(payload);
    }
    return unique;
}

function recordIdentity(record, kind) {
    return JSON.stringify([
        kind,
        record.sourceId,
        record.learner,
        record.academy,
        record.sessionKey ?? record.skill,
        record.course,
        record.minutes ?? record.score,
        record.category ?? null,
        record.revision ?? null,
        record.taughtBy ?? null
    ]);
}

function idempotentReplay(state, scope, key) {
    if (!key) return null;
    const existing = state.idempotency.find(item => item.scope === scope && item.key === key);
    return existing?.result ?? null;
}

function rememberIdempotent(state, scope, key, result) {
    if (!key) return;
    state.idempotency.push({
        id: newId(state, 'idempotency', 'idem'),
        scope,
        key,
        result,
        at: new Date().toISOString()
    });
}

function ensureApplicationReadyForEvidence(application, state) {
    if (application.cancelledAt) {
        fail(409, 'application_cancelled', '申请已取消，不能继续接收凭据');
    }
    const promise = application.promiseId
        ? state.promises.find(item => item.id === application.promiseId)
        : null;
    // New evidence stops once a promise exists. The original academy may still correct or
    // withdraw its own certificates before the class begins, which then triggers review.
    if (promise && promise.status !== 'cancelled') {
        const started = state.learning.some(item =>
            item.applicationId === application.id &&
            ['attended', 'completed'].includes(item.fact));
        if (started || promise.status === 'fulfilled') {
            fail(409, 'evidence_window_closed', '已开始上课，凭据窗口已关闭');
        }
        if (promise.status === 'promised' || promise.status === 'review_required') {
            fail(409, 'evidence_window_closed', '升班承诺已给出，只能由原机构更正或撤回既有证明');
        }
    }
}

export function createApplication({ state, dataset, actor, body, idempotencyKey }) {
    if (actor.role !== 'academic') {
        fail(403, 'forbidden', '只有教务可以建立申请');
    }
    const replay = idempotentReplay(state, 'application.create', idempotencyKey);
    if (replay) return { replayed: true, body: replay };

    const learner = typeof body.learner === 'string' ? body.learner.trim() : '';
    if (!learner) {
        fail(400, 'invalid_field', 'learner 必须是非空字符串');
    }
    const targetClass = classForId(dataset, body.classId);
    // Different applications for the same learner are how a second course is requested;
    // only a duplicate live application for the same target class is blocked.
    if (state.applications.some(item =>
        item.learner === learner &&
        item.classId === targetClass.id &&
        !item.cancelledAt &&
        !item.closedAt)) {
        fail(409, 'application_exists', '该学员在目标班已有进行中的转学申请');
    }
    const program = programForApplication(dataset, targetClass.program);
    const { attendance, exams } = evidencePayloads(body);
    const resolvedAttendance = dedupePayloads(attendance.map(item => resolveAttendance(dataset, item)));
    const resolvedExams = dedupePayloads(exams.map(item => resolveExam(dataset, item)));
    for (const record of [...resolvedAttendance, ...resolvedExams]) {
        if (record.learner !== learner) {
            fail(409, 'learner_mismatch', `凭据 ${record.id} 属于 ${record.learner}，与申请学员 ${learner} 不一致`);
        }
    }

    const now = new Date().toISOString();
    const application = {
        id: newId(state, 'application', 'application'),
        learner,
        classId: targetClass.id,
        programId: program.id,
        programSnapshot: { ...program },
        recognized: null,
        evidenceIds: [],
        createdAt: now,
        updatedAt: now,
        promiseId: null,
        cancelledAt: null,
        closedAt: null
    };
    state.applications.push(application);

    const evidence = [];
    for (const record of resolvedAttendance) {
        evidence.push(addEvidenceRecord({ state, application, actor, kind: 'attendance', record, now }));
    }
    for (const record of resolvedExams) {
        evidence.push(addEvidenceRecord({ state, application, actor, kind: 'exam', record, now }));
    }

    const result = {
        application: applicationView(application),
        evidence: evidence.map(evidenceView)
    };
    rememberIdempotent(state, 'application.create', idempotencyKey, result);
    return { created: true, body: result };
}

export function submitEvidence({ state, dataset, actor, applicationId, body, idempotencyKey }) {
    const application = state.applications.find(item => item.id === applicationId);
    if (!application) {
        fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
    }
    if (actor.role !== 'academic' && actor.role !== 'academy') {
        fail(403, 'forbidden', '只有教务或原出证机构可以登记凭据');
    }
    ensureApplicationReadyForEvidence(application, state);
    const replay = idempotentReplay(state, `evidence.submit:${applicationId}`, idempotencyKey);
    if (replay) return { replayed: true, body: replay };

    const { attendance, exams } = evidencePayloads(body);
    const resolvedAttendance = dedupePayloads(attendance.map(item => resolveAttendance(dataset, item)));
    const resolvedExams = dedupePayloads(exams.map(item => resolveExam(dataset, item)));
    for (const record of [...resolvedAttendance, ...resolvedExams]) {
        if (record.learner !== application.learner) {
            fail(409, 'learner_mismatch', `凭据 ${record.id} 的学员与应用不符`);
        }
        if (actor.role === 'academy' && record.academy !== actor.id) {
            fail(403, 'forbidden', '原机构只能补送自己出具的证明');
        }
    }
    const now = new Date().toISOString();
    const added = [];
    for (const record of resolvedAttendance) {
        added.push(addEvidenceRecord({ state, application, actor, kind: 'attendance', record, now }));
    }
    for (const record of resolvedExams) {
        added.push(addEvidenceRecord({ state, application, actor, kind: 'exam', record, now }));
    }
    application.updatedAt = now;
    const result = { application: applicationView(application), evidence: added.map(evidenceView) };
    rememberIdempotent(state, `evidence.submit:${applicationId}`, idempotencyKey, result);
    return { created: true, body: result };
}

function addEvidenceRecord({ state, application, actor, kind, record, now }) {
    const identity = recordIdentity(record, kind);
    const duplicate = state.evidence.find(item =>
        item.applicationId === application.id &&
        item.status === 'active' &&
        item.identity === identity
    );
    if (duplicate) {
        fail(409, 'duplicate_evidence', `凭据 ${record.id} 已在本申请中登记`, { evidenceId: duplicate.id });
    }
    if (kind === 'attendance') {
        // Revisions are certificate versions of the same session. Only that academy's own
        // newer revision supersedes its old certificate; another school's certificate of
        // the same session is a separate copy and is de-duplicated during evaluation.
        for (const item of state.evidence) {
            if (
                item.applicationId === application.id &&
                item.kind === 'attendance' &&
                item.status === 'active' &&
                item.payload.sessionKey === record.sessionKey &&
                item.payload.academy === record.academy &&
                item.payload.revision < record.revision
            ) {
                item.status = 'superseded';
                item.supersededAt = now;
            }
        }
    }
    const evidence = {
        id: newId(state, 'evidence', 'evidence'),
        applicationId: application.id,
        kind,
        sourceId: record.sourceId,
        identity,
        payload: { ...record },
        status: 'active',
        submittedBy: { role: actor.role, id: actor.id },
        submittedAt: now
    };
    state.evidence.push(evidence);
    application.evidenceIds.push(evidence.id);
    return evidence;
}

export function evidenceView(evidence) {
    const payload = evidence.payload;
    return evidence.kind === 'attendance'
        ? {
            id: evidence.id,
            kind: evidence.kind,
            status: evidence.status,
            sourceId: evidence.sourceId,
            learner: payload.learner,
            academy: payload.academy,
            sessionKey: payload.sessionKey,
            course: payload.course,
            category: payload.category,
            minutes: payload.minutes,
            revision: payload.revision,
            taughtBy: payload.taughtBy,
            unit: unitForCategory(payload.category),
            submittedAt: evidence.submittedAt
        }
        : {
            id: evidence.id,
            kind: evidence.kind,
            status: evidence.status,
            sourceId: evidence.sourceId,
            learner: payload.learner,
            academy: payload.academy,
            course: payload.course,
            skill: payload.skill,
            score: payload.score,
            submittedAt: evidence.submittedAt
        };
}

export function applicationView(application) {
    return {
        id: application.id,
        learner: application.learner,
        classId: application.classId,
        programId: application.programId,
        recognized: application.recognized ? { ...application.recognized } : null,
        evidenceIds: [...application.evidenceIds],
        createdAt: application.createdAt,
        updatedAt: application.updatedAt,
        cancelledAt: application.cancelledAt,
        closedAt: application.closedAt,
        promiseId: application.promiseId
    };
}

export { ownedApplication };

export const units = Object.freeze(['writing', 'live']);
export const unitLabels = Object.freeze({ writing: '书面训练', live: '现场口语' });
export const requirementFields = Object.freeze({ writing: 'writingMin', live: 'liveMin' });
export const activeLearningFacts = Object.freeze(['scheduled', 'assigned', 'attended', 'completed', 'absent']);

export function unitForCategory(category) {
    if (category === 'writing') return 'writing';
    if (category === 'conversation') return 'live';
    return null;
}

export function isActiveEvidence(evidence) {
    return Boolean(evidence) && evidence.status === 'active';
}

function statementSignature(record) {
    return [record.minutes, record.category].join('\u0000');
}

/**
 * One session key identifies one teaching session, even when two academies issue
 * certificates for it. The teaching academy (academy === taughtBy) owns the teaching fact.
 * Each issuer's highest revision is its current statement; transfer certificates are
 * copies, never extra minutes.
 */
export function buildGlobalPools({ learner, evidenceById }) {
    const bySession = new Map();
    for (const evidence of evidenceById.values()) {
        if (!isActiveEvidence(evidence) || evidence.kind !== 'attendance') continue;
        const record = evidence.payload;
        if (record.learner !== learner) continue;
        if (!bySession.has(record.sessionKey)) bySession.set(record.sessionKey, []);
        bySession.get(record.sessionKey).push(evidence);
    }

    const pools = new Map();
    for (const [sessionKey, sessionEvidence] of bySession) {
        const highest = new Map();
        for (const evidence of sessionEvidence) {
            const record = evidence.payload;
            const issuerKey = `${record.academy}\u0000${record.sessionKey}`;
            highest.set(issuerKey, Math.max(highest.get(issuerKey) ?? 0, record.revision));
        }
        const current = sessionEvidence.filter(evidence => {
            const record = evidence.payload;
            return record.revision === highest.get(`${record.academy}\u0000${record.sessionKey}`);
        });
        const teaching = current.filter(evidence => evidence.academy === evidence.payload.taughtBy);
        const authority = teaching.at(-1) ?? current.at(-1);
        const statement = authority.payload;
        const teachingStatements = teaching.map(evidence => statementSignature(evidence.payload));
        const conflict = new Set(teachingStatements).size > 1;
        const categories = new Set(current.map(evidence => evidence.payload.category));
        const categoryConflict = categories.size > 1;
        const transferMismatches = current.filter(evidence => {
            const record = evidence.payload;
            if (record.academy === statement.taughtBy) return false;
            return statementSignature(record) !== statementSignature(statement) ||
                record.category !== statement.category;
        });
        pools.set(sessionKey, {
            sessionKey,
            learner,
            course: statement.course,
            unit: unitForCategory(statement.category),
            taughtBy: statement.taughtBy,
            effectiveMinutes: conflict || categoryConflict ? 0 : statement.minutes,
            conflict: conflict || categoryConflict,
            conflictReasons: conflict || categoryConflict
                ? ['授课机构对同一授课记录的当前证明互相矛盾，须先更正授课事实']
                : [],
            authorityEvidenceId: authority.id,
            currentEvidenceIds: current.map(evidence => evidence.id),
            allEvidenceIds: sessionEvidence.map(evidence => evidence.id),
            transferMismatchEvidenceIds: transferMismatches.map(evidence => evidence.id)
        });
    }
    return pools;
}

/** Pools visible to one application: sessions covered by that application's evidence scope
 *  and by the agreed course version and training units. Truth still comes from the global pool. */
export function scopePools({ application, recognized, program, evidenceById, globalPools }) {
    const inScopeSessions = new Set();
    for (const id of application.evidenceIds) {
        const evidence = evidenceById.get(id);
        if (!isActiveEvidence(evidence) || evidence.kind !== 'attendance') continue;
        const record = evidence.payload;
        if (record.learner !== application.learner) continue;
        if (record.course !== recognized.course) continue;
        const unit = unitForCategory(record.category);
        if (!unit || !recognized.units.includes(unit)) continue;
        if (!globalPools.has(record.sessionKey)) continue;
        inScopeSessions.add(record.sessionKey);
    }
    const pools = new Map();
    for (const sessionKey of inScopeSessions) {
        const global = globalPools.get(sessionKey);
        if (!global) continue;
        if (global.course !== recognized.course) continue;
        if (!global.unit || !recognized.units.includes(global.unit)) continue;
        const scopedIds = application.evidenceIds.filter(id => {
            const evidence = evidenceById.get(id);
            return isActiveEvidence(evidence) &&
                evidence.kind === 'attendance' &&
                evidence.payload.sessionKey === sessionKey;
        });
        const staleIds = scopedIds.filter(id => !global.currentEvidenceIds.includes(id));
        const mismatchIds = global.transferMismatchEvidenceIds.filter(id => scopedIds.includes(id));
        pools.set(sessionKey, {
            ...global,
            key: sessionKey,
            programId: program.id,
            required: program[requirementFields[global.unit]],
            scopeEvidenceIds: scopedIds,
            staleEvidenceIds: staleIds,
            transferMismatchEvidenceIds: mismatchIds
        });
    }
    return pools;
}

function bestIssueStatement(globalPool, evidenceById) {
    const current = globalPool.currentEvidenceIds
        .map(id => evidenceById.get(id))
        .filter(Boolean)
        .map(evidence => evidence.payload);
    return current.find(record => record.academy === record.taughtBy) ?? current.at(-1);
}

/**
 * Apply allocations against the effective teaching facts, oldest first, across every
 * application for the learner. A corrected smaller fact therefore reduces later credit
 * instead of being reused on a second application.
 */
export function consumeAllocations({ allocations, globalPools }) {
    const sorted = [...allocations].sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
    );
    const remaining = new Map([...globalPools].map(([key, pool]) => [key, pool.effectiveMinutes]));
    const valid = new Map();
    for (const allocation of sorted) {
        if (allocation.revokedAt) continue;
        const pool = globalPools.get(allocation.groupKey);
        if (!pool) continue;
        const available = remaining.get(allocation.groupKey) ?? 0;
        const minutes = Math.max(0, Math.min(allocation.minutes, available));
        if (minutes === 0) continue;
        remaining.set(allocation.groupKey, available - minutes);
        valid.set(allocation.id, { ...allocation, effectiveMinutes: minutes });
    }
    return { valid, remaining };
}

export function buildExamSummary({ application, evidenceById, recognized, program }) {
    const exams = [];
    for (const id of application.evidenceIds) {
        const evidence = evidenceById.get(id);
        if (!isActiveEvidence(evidence) || evidence.kind !== 'exam') continue;
        const record = evidence.payload;
        if (record.learner !== application.learner) continue;
        if (record.course !== recognized.course) continue;
        const unit = unitForCategory(record.skill);
        if (!unit || !recognized.units.includes(unit)) continue;
        exams.push({
            evidenceId: evidence.id,
            sourceId: evidence.sourceId,
            academy: record.academy,
            skill: record.skill,
            unit,
            score: record.score
        });
    }
    const oral = exams
        .filter(exam => exam.unit === 'live')
        .sort((left, right) => right.score - left.score);
    return {
        exams,
        best: oral[0],
        required: program.minOralExam,
        met: Boolean(oral[0]) && oral[0].score >= program.minOralExam
    };
}

function buildMaterialsToUpdate({ pools, evidenceById }) {
    const materials = [];
    for (const pool of pools.values()) {
        if (pool.conflict) {
            materials.push({
                kind: 'attendance',
                sessionKey: pool.sessionKey,
                reason: 'conflict',
                requiredFrom: pool.taughtBy,
                evidenceIds: pool.scopeEvidenceIds
            });
        }
        if (pool.staleEvidenceIds.length > 0) {
            materials.push({
                kind: 'attendance',
                sessionKey: pool.sessionKey,
                reason: 'superseded_revision',
                requiredFrom: pool.taughtBy,
                evidenceIds: pool.staleEvidenceIds
            });
        }
        if (pool.transferMismatchEvidenceIds.length > 0) {
            const issuers = pool.transferMismatchEvidenceIds
                .map(id => evidenceById.get(id)?.payload.academy)
                .filter(Boolean);
            materials.push({
                kind: 'attendance',
                sessionKey: pool.sessionKey,
                reason: 'transfer_certificate_mismatch',
                requiredFrom: [...new Set(issuers)],
                teachingAcademy: pool.taughtBy,
                evidenceIds: pool.transferMismatchEvidenceIds
            });
        }
    }
    return materials;
}

function buildNotices({ application, deficiencies, materials, promise, plan, eligible }) {
    const notices = [];
    if (!application.recognized) {
        notices.push({
            kind: 'recognition_required',
            message: '教务尚未用双方认可的课程版本和适用学期确认可折抵训练单元'
        });
    }
    for (const material of materials.filter(item => item.reason === 'transfer_certificate_mismatch')) {
        notices.push({
            kind: 'material_update_required',
            message: `授课记录 ${material.sessionKey} 与原授课机构记录不符，请更新转出证明`,
            requiredMaterials: [material]
        });
    }
    for (const deficiency of deficiencies.filter(item => item.kind === 'evidence_conflict')) {
        notices.push({
            kind: 'correction_required',
            message: '同一授课记录存在互相矛盾的当前证明，须由原授课机构更正授课事实',
            groups: deficiency.groups
        });
    }
    if (!eligible && application.recognized) {
        notices.push({
            kind: 'requirements_outstanding',
            message: '当前先修结果尚未满足，不能给出升班承诺',
            deficiencies
        });
    }
    if (promise?.status === 'review_required') {
        notices.push({
            kind: 'promise_under_review',
            message: '开课前资料被更正，正在重新核对还欠哪些训练',
            validUntil: promise.validUntil
        });
    }
    if (promise?.status === 'fulfilled' && plan) {
        notices.push({
            kind: 'supplement_plan',
            message: '已完成的新班训练保留，补课与暂缓范围见补学计划',
            planId: plan.id
        });
    }
    if (promise?.status === 'fulfilled' && !eligible) {
        notices.push({
            kind: 'continue_scope',
            message: '承诺已兑现并开始上课，不能按未发生处理；可保留已完成部分并按补学计划继续'
        });
    }
    return notices;
}

export function evaluateApplication({
    application,
    program,
    evidenceById,
    allocations,
    applicationsById = new Map(),
    promises,
    plans,
    now
}) {
    const recognized = application.recognized;
    const globalPools = buildGlobalPools({ learner: application.learner, evidenceById });
    const pools = recognized
        ? scopePools({ application, recognized, program, evidenceById, globalPools })
        : new Map();
    const { valid, remaining } = consumeAllocations({ allocations, globalPools });

    const credits = Object.fromEntries(units.map(unit => [unit, {
        unit,
        label: unitLabels[unit],
        required: program[requirementFields[unit]],
        credited: 0,
        met: false,
        sources: []
    }]));
    for (const allocation of valid.values()) {
        if (allocation.applicationId !== application.id) continue;
        const pool = pools.get(allocation.groupKey);
        if (!pool || pool.unit !== allocation.unit) continue;
        const credit = credits[allocation.unit];
        const room = Math.max(0, credit.required - credit.credited);
        const counted = Math.min(room, allocation.effectiveMinutes);
        if (counted === 0) continue;
        credit.credited += counted;
        credit.sources.push({
            allocationId: allocation.id,
            sessionKey: pool.sessionKey,
            units: countUnits(pool, evidenceById),
            taughtBy: pool.taughtBy,
            minutes: counted
        });
    }
    for (const credit of Object.values(credits)) {
        credit.credited = Math.min(credit.credited, credit.required);
        credit.met = credit.credited >= credit.required;
    }

    const exam = recognized
        ? buildExamSummary({ application, evidenceById, recognized, program })
        : { exams: [], best: undefined, required: program.minOralExam, met: false };

    const blockingConflict = [...pools.values()].some(pool => pool.conflict);
    const deficiencies = [];
    for (const unit of units) {
        const credit = credits[unit];
        if (!credit.met) {
            deficiencies.push({
                kind: 'training',
                unit,
                required: credit.required,
                credited: credit.credited,
                shortMinutes: Math.max(0, credit.required - credit.credited)
            });
        }
    }
    if (!exam.met) {
        deficiencies.push({
            kind: 'exam',
            skill: 'conversation',
            required: exam.required,
            credited: exam.best?.score ?? 0,
            shortPoints: Math.max(0, exam.required - (exam.best?.score ?? 0))
        });
    }
    if (blockingConflict) {
        deficiencies.push({
            kind: 'evidence_conflict',
            message: '同一授课记录存在互相矛盾的当前证明，须先更正',
            groups: [...pools.values()].filter(pool => pool.conflict).map(pool => ({
                sessionKey: pool.sessionKey,
                taughtBy: pool.taughtBy,
                evidenceIds: pool.scopeEvidenceIds
            }))
        });
    }

    const eligible = recognized !== null && !blockingConflict && deficiencies.length === 0;

    const materials = buildMaterialsToUpdate({ pools, evidenceById });
    const poolSummaries = [...pools.values()].map(pool => {
        const allocationsForPool = [...valid.values()].filter(item => item.groupKey === pool.key);
        const others = [];
        for (const item of allocationsForPool) {
            if (item.applicationId === application.id) continue;
            const other = applicationsById.get(item.applicationId);
            if (!other) continue;
            if (others.some(entry => entry.id === other.id)) continue;
            others.push({
                id: other.id,
                crossUse: other.programSnapshot?.crossUse ?? true
            });
        }
        return {
            key: pool.key,
            sessionKey: pool.sessionKey,
            course: pool.course,
            unit: pool.unit,
            label: unitLabels[pool.unit],
            taughtBy: pool.taughtBy,
            required: pool.required,
            effectiveMinutes: pool.effectiveMinutes,
            remainingMinutes: Math.max(0, remaining.get(pool.key) ?? 0),
            conflict: pool.conflict,
            conflictReasons: pool.conflictReasons,
            authorityEvidenceId: pool.authorityEvidenceId,
            evidenceIds: pool.scopeEvidenceIds,
            staleEvidenceIds: pool.staleEvidenceIds,
            transferMismatchEvidenceIds: pool.transferMismatchEvidenceIds,
            allocatedByThisApplication: allocationsForPool
                .filter(item => item.applicationId === application.id)
                .reduce((sum, item) => sum + item.effectiveMinutes, 0),
            crossUseAllowed: program.crossUse,
            lockedForOtherApplications: others.some(other => other.crossUse === false),
            usedByApplications: others.map(other => other.id)
        };
    });

    const promise = promises
        .filter(item => item.applicationId === application.id)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;
    const plan = plans
        .filter(item => item.applicationId === application.id && item.status !== 'cancelled')
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;

    let status;
    if (application.cancelledAt) {
        status = 'cancelled';
    } else if (!recognized) {
        status = 'awaiting_recognition';
    } else if (promise?.status === 'fulfilled') {
        status = eligible ? 'fulfilled' : 'supplement_required';
    } else if (!eligible) {
        status = promise ? 'review_required' : 'pending_requirements';
    } else if (promise?.status === 'cancelled') {
        status = 'eligible';
    } else if (promise) {
        status = 'promised';
    } else {
        status = 'eligible';
    }

    return {
        at: now,
        recognized: recognized ? { ...recognized } : null,
        program: {
            id: program.id,
            fromCourse: program.fromCourse,
            term: program.term,
            writingMin: program.writingMin,
            liveMin: program.liveMin,
            minOralExam: program.minOralExam,
            crossUse: program.crossUse
        },
        eligible,
        status,
        credits: Object.values(credits),
        exam,
        deficiencies,
        pools: poolSummaries,
        materialsToUpdate: materials,
        conflicts: poolSummaries.filter(pool => pool.conflict).map(pool => ({
            sessionKey: pool.sessionKey,
            taughtBy: pool.taughtBy,
            evidenceIds: pool.scopeEvidenceIds,
            reasons: pool.conflictReasons
        })),
        promise,
        plan,
        notices: buildNotices({ application, deficiencies, materials, promise, plan, eligible })
    };
}

function countUnits(pool, evidenceById) {
    const counts = {};
    for (const id of pool.currentEvidenceIds) {
        const record = evidenceById.get(id)?.payload;
        if (!record) continue;
        counts[record.category] = (counts[record.category] ?? 0) + 1;
    }
    return counts;
}

export function termEnd(term, now = new Date()) {
    const current = new Date(now);
    const year = current.getUTCFullYear();
    if (term === 'winter') {
        const end = new Date(Date.UTC(year, 1, 28));
        return (end >= current ? end : new Date(Date.UTC(year + 1, 1, 28))).toISOString().slice(0, 10);
    }
    if (term === 'spring') {
        const end = new Date(Date.UTC(year, 7, 31));
        return (end >= current ? end : new Date(Date.UTC(year + 1, 7, 31))).toISOString().slice(0, 10);
    }
    return new Date(Date.UTC(year, current.getUTCMonth(), current.getUTCDate() + 180)).toISOString().slice(0, 10);
}

export function effectivePromiseStatus(promise, now = new Date().toISOString()) {
    if (!promise) return null;
    if (promise.status === 'cancelled' || promise.status === 'fulfilled') return promise.status;
    if (promise.validUntil && promise.validUntil < String(now).slice(0, 10)) return 'lapsed';
    return promise.status;
}

/**
 * Seats are held per learner: facts, promises and plan reservations for the same learner
 * do not stack into extra seats, but different learners each consume their own.
 */
export function seatUsage({ classRecord, promises, plans, learning, now }) {
    const today = String(now).slice(0, 10);
    const holders = new Map();
    const hold = (learner, ordinary, oral, extraOral = false) => {
        const current = holders.get(learner) ?? { ordinary: 0, oral: 0 };
        current.ordinary = Math.max(current.ordinary, ordinary);
        current.oral = extraOral ? current.oral + oral : Math.max(current.oral, oral);
        holders.set(learner, current);
    };
    for (const promise of promises.filter(item => item.classId === classRecord.id)) {
        if (promise.status === 'cancelled' || promise.status === 'awaiting_seat') continue;
        if ((promise.status === 'promised' || promise.status === 'review_required') &&
            promise.validUntil && promise.validUntil < today) {
            continue;
        }
        hold(promise.learner, promise.seat?.ordinary ?? 0, promise.seat?.oral ?? 0);
    }
    for (const fact of learning.filter(item =>
        item.classId === classRecord.id && activeLearningFacts.includes(item.fact))) {
        hold(fact.learner, 1, 0);
    }
    const reservations = [];
    for (const plan of plans) {
        if (plan.status === 'cancelled') continue;
        for (const reservation of plan.seatReservations ?? []) {
            if (reservation.classId !== classRecord.id || reservation.status === 'cancelled') continue;
            const learner = reservation.learner;
            hold(learner, reservation.ordinary ?? 0, reservation.oral ?? 0, true);
            reservations.push(reservation);
        }
    }
    let ordinary = 0;
    let oral = 0;
    for (const seat of holders.values()) {
        ordinary += seat.ordinary;
        oral += seat.oral;
    }
    return {
        classId: classRecord.id,
        capacity: { ordinary: classRecord.ordinary, oral: classRecord.oral },
        occupied: { ordinary, oral },
        free: {
            ordinary: Math.max(0, classRecord.ordinary - ordinary),
            oral: Math.max(0, classRecord.oral - oral)
        },
        holders: [...holders.entries()].map(([learner, seat]) => ({ learner, ...seat }))
    };
}

export function requiredSeat({ learner, classId, learning }) {
    const seated = learning.some(fact =>
        fact.classId === classId && fact.learner === learner && activeLearningFacts.includes(fact.fact));
    return { ordinary: seated ? 0 : 1, oral: 1, alreadySeated: seated };
}

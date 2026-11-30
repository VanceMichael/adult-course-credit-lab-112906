import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { openApp } from '../tools/app.mjs';

const tokens = {
    academic: 'academic-token',
    learnerA: 'learner-a-token',
    learnerB: 'learner-b-token',
    academyQ: 'academy-q-token',
    academyV: 'academy-v-token',
    teacher1: 'teacher-1-token'
};

let fixedNow = new Date('2026-11-30T08:00:00.000Z');

async function start() {
    const server = await openApp({ now: () => fixedNow });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const close = () => new Promise(resolve => server.close(resolve));

    async function call(method, path, { token, body, idempotencyKey } = {}) {
        const response = await fetch(base + path, {
            method,
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
    }
    return { server, call, close };
}

const evidenceBody = {
    attendance: ['credit-a', 'credit-b', 'credit-c', 'credit-d'],
    exams: ['exam-a', 'exam-b']
};

test('转学课时只按一次授课事实计入，跨校重复出证去重', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-11-30T08:00:00.000Z');
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const before = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    // credit-a/credit-b/credit-d are one 180-minute session; the teaching academy's revision 2
    // (80 minutes) is the current fact, and the transfer certificate is a copy of it.
    const livePool = before.body.evaluation.pools.find(pool => pool.unit === 'live');
    assert.equal(livePool.effectiveMinutes, 80);
    assert.equal(livePool.authorityEvidenceId, 'evidence-0004');
    assert.deepEqual(livePool.transferMismatchEvidenceIds, ['evidence-0002']);
    const writingPool = before.body.evaluation.pools.find(pool => pool.unit === 'writing');
    assert.equal(writingPool.effectiveMinutes, 360);
    assert.equal(before.body.evaluation.eligible, false);

    const allocation = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: livePool.key, unit: 'live', minutes: 80 }
    });
    assert.equal(allocation.status, 201, JSON.stringify(allocation.body));
    assert.ok(allocation.body.evaluation.deficiencies.some(item => item.unit === 'live' && item.shortMinutes === 70));
    assert.equal(allocation.body.evaluation.credits.find(item => item.unit === 'live').credited, 80);
    const duplicate = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: livePool.key, unit: 'live', minutes: 60 }
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.code, 'allocation_exceeds_source');
});

test('先修不足不能承诺，现场口语不能用书面训练包顶替', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', `/api/applications`, {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-1', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'winter', units: ['writing', 'live'] }
    });
    const before = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(before.body.evaluation.eligible, false);
    const writingPool = before.body.evaluation.pools.find(pool => pool.unit === 'writing');
    const wrongUnit = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writingPool.key, unit: 'live', minutes: 60 }
    });
    assert.equal(wrongUnit.status, 409);
    assert.equal(wrongUnit.body.error.code, 'unit_mismatch');

    const promise = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(promise.status, 409);
    assert.equal(promise.body.error.code, 'prerequisites_not_met');
});

test('同一训练单元的划拨上限以入班合同为准', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const evaluation = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    const writing = evaluation.body.evaluation.pools.find(pool => pool.unit === 'writing');
    const over = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 300 }
    });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, 'allocation_exceeds_contract');
    const partial = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 100 }
    });
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    const credit = partial.body.evaluation.credits.find(item => item.unit === 'writing');
    assert.equal(credit.credited, 100);
    const pool = partial.body.evaluation.pools.find(item => item.key === writing.key);
    assert.equal(pool.remainingMinutes, 260);
});

test('跨申请重复使用受原入班合同限制', async t => {
    const { call, close } = await start();
    t.after(close);
    const first = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-1', ...evidenceBody }
    });
    const firstId = first.body.application.id;
    await call('POST', `/api/applications/${firstId}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'winter', units: ['writing'] }
    });
    const view = await call('GET', `/api/applications/${firstId}/evaluate`, { token: tokens.academic });
    const writing = view.body.evaluation.pools.find(pool => pool.unit === 'writing');
    const firstAllocation = await call('POST', `/api/applications/${firstId}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 100 }
    });
    assert.equal(firstAllocation.status, 201, JSON.stringify(firstAllocation.body));

    // A second application for a different learner is not allowed to reuse the same person's facts.
    const other = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-b', classId: 'class-2', attendance: [], exams: [] }
    });
    assert.equal(other.status, 400);
});

test('漏记的口语环节：更正后重新判断还欠什么，转出证明不符时告知更新材料', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-11-30T08:00:00.000Z');
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const evaluation = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    const live = evaluation.body.evaluation.pools.find(pool => pool.unit === 'live');
    assert.equal(live.effectiveMinutes, 80);

    // The learner can see that the transfer certificate must be updated.
    const learnerNotices = await call('GET', `/api/applications/${id}/notices`, { token: tokens.learnerA });
    assert.ok(learnerNotices.body.materialsToUpdate.some(material =>
        material.reason === 'transfer_certificate_mismatch' &&
        material.sessionKey === 'shared-37'
    ));

    // The issuing academy is told to update the material, and only sees its own certificate.
    const academyNotices = await call('GET', `/api/applications/${id}/notices`, { token: tokens.academyV });
    assert.equal(academyNotices.status, 200);
    const mismatch = academyNotices.body.notices.find(item => item.kind === 'material_update_required');
    assert.ok(mismatch);
    assert.deepEqual(mismatch.requiredMaterials[0].requiredFrom, ['school-v']);
    assert.ok(!JSON.stringify(academyNotices.body).includes('person-b'));

    // The original academy supplies a corrected certificate with a higher revision.
    const corrected = await call('POST', `/api/applications/${id}/evidence`, {
        token: tokens.academyQ,
        body: {
            attendance: [{
                id: 'credit-e', learner: 'person-a', academy: 'school-q', sessionKey: 'shared-37',
                course: 'foundation-3', category: 'conversation', minutes: 160, revision: 3, taughtBy: 'school-q'
            }]
        }
    });
    assert.equal(corrected.status, 201, JSON.stringify(corrected.body));
    const after = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    const liveAfter = after.body.evaluation.pools.find(pool => pool.unit === 'live');
    assert.equal(liveAfter.effectiveMinutes, 160);
    // Q's revision 3 supersedes Q's revision 2; V's copy of the earlier 180-minute statement
    // is a transfer certificate that no longer matches the teaching fact.
    assert.ok(liveAfter.transferMismatchEvidenceIds.length >= 1);
    const learnerAfter = await call('GET', `/api/applications/${id}/notices`, { token: tokens.learnerA });
    assert.ok(learnerAfter.body.materialsToUpdate.some(material =>
        material.reason === 'transfer_certificate_mismatch' && material.requiredFrom.includes('school-v')
    ));
});

test('原机构不能查看目标班其他学员信息', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    const academyView = await call('GET', `/api/applications/${id}`, { token: tokens.academyQ });
    assert.equal(academyView.status, 200);
    assert.ok(!JSON.stringify(academyView.body).includes('person-b'));
    const roster = await call('GET', '/api/classes/class-2/roster', { token: tokens.academyQ });
    assert.equal(roster.status, 403);
    const otherAcademy = await call('GET', `/api/applications/${id}`, { token: tokens.academyV });
    assert.equal(otherAcademy.status, 200);
    assert.ok(!JSON.stringify(otherAcademy.body).includes('person-b'));
    const none = await call('GET', '/api/applications/application-9999', { token: tokens.academyV });
    assert.equal(none.status, 404);
});

test('学员只能看到自己的折抵、有效期和更正后可继续范围', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const view = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.learnerA });
    assert.equal(view.status, 200);
    assert.equal(view.body.application.learner, 'person-a');
    const denied = await call('GET', `/api/applications/${id}`, { token: tokens.learnerB });
    assert.equal(denied.status, 403);
    const notices = await call('GET', `/api/applications/${id}/notices`, { token: tokens.learnerA });
    assert.equal(notices.status, 200);
});

test('教师从班级只查有效到课和待办训练', async t => {
    const { call, close } = await start();
    t.after(close);
    const roster = await call('GET', '/api/classes/class-1/roster', { token: tokens.teacher1 });
    assert.equal(roster.status, 200);
    assert.ok(roster.body.learners.length >= 2);
    const personA = roster.body.learners.find(item => item.learner === 'person-a');
    assert.equal(personA.validAttendance.length, 1);
    assert.equal(personA.pendingTraining.length, 1);
    assert.ok(!JSON.stringify(roster.body).includes('credit-a'));
    const outside = await call('GET', '/api/classes/class-2/roster', { token: tokens.teacher1 });
    assert.equal(outside.status, 403);
});

test('升班承诺可兑现组合，兑现后撤证不可当作未发生，补学保留已完成部分', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-12-01T08:00:00.000Z');
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    // First, an eligible-but-incomplete promise is refused.
    const refused = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'prerequisites_not_met');

    // Original academy records an additional live session, making up the missing oral part.
    const extra = await call('POST', `/api/applications/${id}/evidence`, {
        token: tokens.academyQ,
        body: {
            attendance: [{
                id: 'credit-f', learner: 'person-a', academy: 'school-q', sessionKey: 'oral-77',
                course: 'foundation-3', category: 'conversation', minutes: 90, revision: 1, taughtBy: 'school-q'
            }]
        }
    });
    assert.equal(extra.status, 201, JSON.stringify(extra.body));
    const ready = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    const writing = ready.body.evaluation.pools.find(pool => pool.unit === 'writing');
    const live = ready.body.evaluation.pools.find(pool => pool.sessionKey === 'shared-37');
    const extraLive = ready.body.evaluation.pools.find(pool => pool.sessionKey === 'oral-77');
    const w = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 180 }
    });
    assert.equal(w.status, 201, JSON.stringify(w.body));
    const l1 = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: live.key, unit: 'live', minutes: 80 }
    });
    assert.equal(l1.status, 201, JSON.stringify(l1.body));
    const l2 = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: extraLive.key, unit: 'live', minutes: 70 }
    });
    assert.equal(l2.status, 201, JSON.stringify(l2.body));
    const readyNow = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(readyNow.body.evaluation.eligible, true, JSON.stringify(readyNow.body.evaluation.deficiencies));
    const promise = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(promise.status, 201, JSON.stringify(promise.body));
    assert.equal(promise.body.promise.seat.oral, 1);
    assert.equal(promise.body.promise.seat.ordinary, 1);
    assert.ok(promise.body.promise.validUntil);

    const fact = await call('POST', '/api/classes/class-2/learning', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', training: 'discussion-4', at: '2026-12-03', fact: 'completed' }
    });
    assert.equal(fact.status, 201, JSON.stringify(fact.body));
    assert.equal(fact.body.promise.status, 'fulfilled');

    // Before class starts the original academy corrects attendance downward; the promise
    // has already been fulfilled, so it cannot be treated as never having happened.
    const details = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    const evidenceId = details.body.evaluation.pools.find(pool => pool.sessionKey === 'shared-37').authorityEvidenceId;
    const corrected = await call('POST', `/api/applications/${id}/evidence/${evidenceId}`, {
        token: tokens.academyQ,
        body: {
            record: {
                id: 'credit-d', learner: 'person-a', academy: 'school-q', sessionKey: 'shared-37',
                course: 'foundation-3', category: 'conversation', minutes: 20, revision: 3, taughtBy: 'school-q'
            }
        }
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    const afterWithdraw = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(afterWithdraw.body.evaluation.promise.status, 'fulfilled');
    assert.equal(afterWithdraw.body.evaluation.status, 'supplement_required');
    assert.ok(afterWithdraw.body.evaluation.deficiencies.some(item => item.unit === 'live'));
    assert.ok(afterWithdraw.body.evaluation.notices.some(item => item.kind === 'continue_scope'));

    const plan = await call('POST', `/api/applications/${id}/plan`, {
        token: tokens.academic,
        body: { supplement: { live: { source: 'target_academy', training: 'oral-makeup', at: '2026-12-10' } } }
    });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    assert.ok(plan.body.plan.items.some(item => item.kind === 'retain_completed'));
    assert.ok(plan.body.plan.items.some(item => item.kind === 'supplement_training'));
    assert.ok(plan.body.plan.items.some(item => item.kind === 'defer_training'));

    const cancel = await call('POST', `/api/applications/${id}/cancel`, { token: tokens.academic, body: {} });
    assert.equal(cancel.status, 409);
    assert.equal(cancel.body.error.code, 'promise_fulfilled');
});

test('补学计划不能另许超过真实剩余席位的组合', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-1', attendance: ['credit-c'], exams: ['exam-a'] }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'winter', units: ['writing', 'live'] }
    });
    // class-1 has one oral seat already used by person-a's own promise path; reserve more than exists.
    const plan = await call('POST', `/api/applications/${id}/plan`, {
        token: tokens.academic,
        body: { seatReservations: [{ ordinary: 1, oral: 1 }, { ordinary: 0, oral: 1 }] }
    });
    assert.equal(plan.status, 409);
    assert.equal(plan.body.error.code, 'seats_unavailable');
});

test('拒绝重复凭据，且幂等键可安全重放', async t => {
    const { call, close } = await start();
    t.after(close);
    const first = await call('POST', '/api/applications', {
        token: tokens.academic,
        idempotencyKey: 'create-1',
        body: { learner: 'person-a', classId: 'class-2', attendance: ['credit-c'], exams: ['exam-b'] }
    });
    assert.equal(first.status, 201);
    const replay = await call('POST', '/api/applications', {
        token: tokens.academic,
        idempotencyKey: 'create-1',
        body: { learner: 'person-a', classId: 'class-2', attendance: ['credit-c'], exams: ['exam-b'] }
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.application.id, first.body.application.id);
    const duplicate = await call('POST', `/api/applications/${first.body.application.id}/evidence`, {
        token: tokens.academic,
        body: { attendance: ['credit-c'] }
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.code, 'duplicate_evidence');
});

test('机构格式不符或引用不存在的凭据会被拒绝', async t => {
    const { call, close } = await start();
    t.after(close);
    const badShape = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: {
            learner: 'person-a',
            classId: 'class-2',
            attendance: [{ id: 'x', learner: 'person-a' }],
            exams: []
        }
    });
    assert.equal(badShape.status, 400);
    assert.equal(badShape.body.error.code, 'invalid_record');
    const missing = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', attendance: ['nope'], exams: [] }
    });
    assert.equal(missing.status, 404);
    const mismatch = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: {
            learner: 'person-a',
            classId: 'class-2',
            attendance: [{ ...{
                id: 'credit-e', learner: 'person-a', academy: 'school-q', sessionKey: 'shared-99',
                course: 'foundation-3', category: 'conversation', minutes: 60, revision: 1, taughtBy: 'school-q'
            }, id: 'credit-a' }],
            exams: []
        }
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error.code, 'source_mismatch');
});

test('已获位置的其他学员不会被挤出，且普通位不能替代口语辅导位', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-12-01T08:00:00.000Z');

    // class-3 has 2 oral seats; give person-b the only ordinary seat arrangement and take one oral.
    const first = await call('POST', '/api/classes/class-3/learning', {
        token: tokens.teacher1,
        body: { learner: 'person-b', classId: 'class-3', training: 'dialogue-9', at: '2026-12-05', fact: 'assigned' }
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));

    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-3', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'winter', units: ['writing', 'live'] }
    });
    const extra = await call('POST', `/api/applications/${id}/evidence`, {
        token: tokens.academyQ,
        body: {
            attendance: [{
                id: 'credit-f', learner: 'person-a', academy: 'school-q', sessionKey: 'oral-77',
                course: 'foundation-3', category: 'conversation', minutes: 90, revision: 1, taughtBy: 'school-q'
            }]
        }
    });
    assert.equal(extra.status, 201, JSON.stringify(extra.body));
    const view = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    for (const credit of view.body.evaluation.credits) {
        let left = credit.required;
        for (const pool of view.body.evaluation.pools.filter(item => item.unit === credit.unit)) {
            if (left === 0) break;
            const minutes = Math.min(pool.effectiveMinutes, left);
            if (minutes === 0) continue;
            const allocation = await call('POST', `/api/applications/${id}/allocations`, {
                token: tokens.academic,
                body: { groupKey: pool.key, unit: pool.unit, minutes }
            });
            assert.equal(allocation.status, 201, JSON.stringify(allocation.body));
            left -= minutes;
        }
    }
    const ready = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(ready.body.evaluation.eligible, true, JSON.stringify(ready.body.evaluation.deficiencies));

    // Asking for a second ordinary seat or no oral seat is refused: the required combination
    // is one ordinary plus one oral place.
    const noOral = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 0 } }
    });
    assert.equal(noOral.status, 400);
    const promise = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(promise.status, 201, JSON.stringify(promise.body));

    // person-b's assigned seat is still represented in the class usage.
    const seats = await call('GET', '/api/classes/class-3/seats', { token: tokens.academic });
    assert.deepEqual(seats.body.class.seats.holders.map(holder => holder.learner).sort(), ['person-a', 'person-b']);
    assert.equal(seats.body.class.seats.free.oral, 1);
});

test('开课前原校更正会自动把承诺转入复核并重新给出欠项', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-12-01T08:00:00.000Z');
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    await call('POST', `/api/applications/${id}/evidence`, {
        token: tokens.academyQ,
        body: {
            attendance: [{
                id: 'credit-f', learner: 'person-a', academy: 'school-q', sessionKey: 'oral-77',
                course: 'foundation-3', category: 'conversation', minutes: 90, revision: 1, taughtBy: 'school-q'
            }]
        }
    });
    const view = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    for (const credit of view.body.evaluation.credits) {
        let left = credit.required;
        for (const pool of view.body.evaluation.pools.filter(item => item.unit === credit.unit)) {
            if (left === 0) break;
            const minutes = Math.min(pool.effectiveMinutes, left);
            if (minutes === 0) continue;
            const allocation = await call('POST', `/api/applications/${id}/allocations`, {
                token: tokens.academic,
                body: { groupKey: pool.key, unit: pool.unit, minutes }
            });
            assert.equal(allocation.status, 201, JSON.stringify(allocation.body));
            left -= minutes;
        }
    }
    const promise = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(promise.status, 201, JSON.stringify(promise.body));
    assert.equal(promise.body.promise.status, 'promised');

    const qEvidence = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academyQ });
    const target = qEvidence.body.ownEvidence.find(item => item.sessionKey === 'oral-77');
    const correction = await call('POST', `/api/applications/${id}/evidence/${target.id}`, {
        token: tokens.academyQ,
        body: {
            record: {
                id: 'credit-f', learner: 'person-a', academy: 'school-q', sessionKey: 'oral-77',
                course: 'foundation-3', category: 'conversation', minutes: 10, revision: 2, taughtBy: 'school-q'
            }
        }
    });
    assert.equal(correction.status, 200, JSON.stringify(correction.body));
    const after = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(after.body.evaluation.promise.status, 'review_required');
    assert.ok(after.body.evaluation.deficiencies.some(item => item.unit === 'live'));

    const review = await call('POST', `/api/applications/${id}/review`, { token: tokens.academic });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.ok(review.body.evaluation.deficiencies.some(item => item.unit === 'live'));
    assert.equal(review.body.promise.status, 'review_required');
});

test('划拨只能使用本次许可覆盖的凭据', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', attendance: ['credit-c'], exams: ['exam-b'] }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    // credit-a/b/d exist in the source data but are outside this application's evidence scope.
    const hidden = await call('POST', `/api/applications/${id}/allocations`, {
        token: tokens.academic,
        body: { groupKey: 'shared-37', unit: 'live', minutes: 10 }
    });
    assert.equal(hidden.status, 404);
    assert.equal(hidden.body.error.code, 'pool_not_found');
});

test('状态可持久化并在重启后保持承诺与席位', async t => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'records-'));
    const stateFile = join(directory, 'state.json');
    const first = await openApp({ stateFile, now: () => new Date('2026-12-01T08:00:00.000Z') });
    first.listen(0, '127.0.0.1');
    await once(first, 'listening');
    const base1 = `http://127.0.0.1:${first.address().port}`;
    const request = async (url, options) => {
        const response = await fetch(base1 + url, options);
        return { status: response.status, body: await response.json() };
    };
    const created = await request('/api/applications', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokens.academic}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ learner: 'person-a', classId: 'class-2', ...evidenceBody })
    });
    assert.equal(created.status, 201);
    await new Promise(resolve => first.close(resolve));

    const second = await openApp({ stateFile, now: () => new Date('2026-12-01T08:00:00.000Z') });
    second.listen(0, '127.0.0.1');
    await once(second, 'listening');
    const base2 = `http://127.0.0.1:${second.address().port}`;
    t.after(() => new Promise(resolve => second.close(resolve)));
    const listed = await fetch(`${base2}/api/applications`, {
        headers: { Authorization: `Bearer ${tokens.academic}` }
    });
    const applications = await listed.json();
    assert.equal(applications.length, 1);
    assert.equal(applications[0].learner, 'person-a');
});

test('部分划拨后的余额用在另一门课时须按原先合同核对', async t => {
    const { call, close } = await start();
    t.after(close);
    fixedNow = new Date('2026-12-01T08:00:00.000Z');

    // entry-c (class-1) has crossUse:false; entry-d (class-2) allows cross-use.
    const first = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-1', attendance: ['credit-c'], exams: ['exam-b'] }
    });
    const firstId = first.body.application.id;
    await call('POST', `/api/applications/${firstId}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'winter', units: ['writing', 'live'] }
    });
    const firstView = await call('GET', `/api/applications/${firstId}/evaluate`, { token: tokens.academic });
    const writing = firstView.body.evaluation.pools.find(pool => pool.unit === 'writing');
    const partial = await call('POST', `/api/applications/${firstId}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 100 }
    });
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    assert.equal(partial.body.evaluation.pools.find(pool => pool.key === writing.key).remainingMinutes, 260);

    const second = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', attendance: ['credit-c'], exams: ['exam-b'] }
    });
    const secondId = second.body.application.id;
    await call('POST', `/api/applications/${secondId}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const reuse = await call('POST', `/api/applications/${secondId}/allocations`, {
        token: tokens.academic,
        body: { groupKey: writing.key, unit: 'writing', minutes: 60 }
    });
    assert.equal(reuse.status, 409);
    assert.equal(reuse.body.error.code, 'cross_use_forbidden');
    assert.deepEqual(reuse.body.error.details.lockedByApplications, [firstId]);
});

test('考试成绩也可由原机构更正并重新判断口语先修', async t => {
    const { call, close } = await start();
    t.after(close);
    const created = await call('POST', '/api/applications', {
        token: tokens.academic,
        body: { learner: 'person-a', classId: 'class-2', ...evidenceBody }
    });
    const id = created.body.application.id;
    await call('POST', `/api/applications/${id}/recognize`, {
        token: tokens.academic,
        body: { course: 'foundation-3', term: 'spring', units: ['writing', 'live'] }
    });
    const view = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(view.body.evaluation.exam.best.score, 75);
    assert.equal(view.body.evaluation.exam.met, true);
    const examEvidence = view.body.evaluation.exam.best.evidenceId;

    const correction = await call('POST', `/api/applications/${id}/evidence/${examEvidence}`, {
        token: tokens.academyQ,
        body: {
            record: {
                id: 'exam-a', learner: 'person-a', academy: 'school-q',
                skill: 'conversation', score: 60, course: 'foundation-3'
            }
        }
    });
    assert.equal(correction.status, 200, JSON.stringify(correction.body));
    const after = await call('GET', `/api/applications/${id}/evaluate`, { token: tokens.academic });
    assert.equal(after.body.evaluation.exam.met, false);
    assert.ok(after.body.evaluation.deficiencies.some(item => item.kind === 'exam' && item.shortPoints === 10));
    const promise = await call('POST', `/api/applications/${id}/promise`, {
        token: tokens.academic,
        body: { seat: { ordinary: 1, oral: 1 } }
    });
    assert.equal(promise.status, 409);
});

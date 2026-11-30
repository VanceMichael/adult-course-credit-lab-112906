import { readFile } from 'node:fs/promises';
import { fail, isPlainObject } from './util.mjs';

const dataUrl = new URL('../data/', import.meta.url);

export const attendanceCategories = Object.freeze(['writing', 'conversation']);
export const examSkills = Object.freeze(['writing', 'conversation']);
export const attendanceFields = Object.freeze([
    'id',
    'learner',
    'academy',
    'sessionKey',
    'course',
    'category',
    'minutes',
    'revision',
    'taughtBy'
]);
export const examFields = Object.freeze(['id', 'learner', 'academy', 'skill', 'score', 'course']);

async function read(file) {
    const source = await readFile(new URL(file, dataUrl), 'utf8');
    return JSON.parse(source);
}

export async function loadDataset() {
    const names = ['index', 'attendance', 'exams', 'programs', 'classes', 'learning'];
    const raw = Object.fromEntries(await Promise.all(names.map(async name => [
        name,
        await readFile(new URL(`${name}.json`, dataUrl), 'utf8')
    ])));
    const parsed = Object.fromEntries(names.map(name => [name, JSON.parse(raw[name])]));
    const dataset = buildDataset(parsed);
    dataset.recordsByStream = Object.fromEntries(names.filter(name => name !== 'index').map(name => [name, parsed[name]]));
    dataset.rawByStream = Object.fromEntries(names.filter(name => name !== 'index').map(name => [name, raw[name]]));
    return dataset;
}

export function buildDataset({ index, attendance, exams, programs, classes, learning }) {
    const maps = {
        attendance: new Map(attendance.map(row => [row.id, row])),
        exams: new Map(exams.map(row => [row.id, row])),
        programs: new Map(programs.map(row => [row.id, row])),
        classes: new Map(classes.map(row => [row.id, row])),
        learning: new Map(learning.map(row => [row.id, row]))
    };
    for (const cls of classes) {
        if (!maps.programs.has(cls.program)) {
            throw new Error(`班级 ${cls.id} 引用了不存在的入班标准 ${cls.program}`);
        }
    }
    for (const fact of learning) {
        if (!maps.classes.has(fact.class)) {
            throw new Error(`教学事实 ${fact.id} 引用了不存在的班级 ${fact.class}`);
        }
    }
    return { index, attendance, exams, programs, classes, learning, maps };
}

export function programForApplication(dataset, programId) {
    const program = dataset.maps.programs.get(programId);
    if (!program) {
        fail(404, 'program_not_found', `入班标准 ${programId} 不存在`);
    }
    return program;
}

export function classForId(dataset, classId) {
    const cls = dataset.maps.classes.get(classId);
    if (!cls) {
        fail(404, 'class_not_found', `班级 ${classId} 不存在`);
    }
    return cls;
}

function requireKeys(value, fields, label) {
    if (!isPlainObject(value)) {
        fail(400, 'invalid_record', `${label} 必须是对象`);
    }
    const keys = Object.keys(value).sort();
    const expected = [...fields].sort();
    if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i])) {
        fail(400, 'invalid_record', `${label} 字段必须与机构合成格式一致`, {
            expected: [...fields],
            received: Object.keys(value)
        });
    }
}

export function validateAttendanceRecord(record, label = 'attendance') {
    requireKeys(record, attendanceFields, label);
    const result = {
        id: record.id,
        learner: record.learner,
        academy: record.academy,
        sessionKey: record.sessionKey,
        course: record.course,
        category: record.category,
        minutes: record.minutes,
        revision: record.revision,
        taughtBy: record.taughtBy
    };
    for (const field of ['id', 'learner', 'academy', 'sessionKey', 'course', 'taughtBy']) {
        if (typeof result[field] !== 'string' || result[field].trim() === '') {
            fail(400, 'invalid_record', `${label}.${field} 必须是非空字符串`);
        }
    }
    if (!attendanceCategories.includes(result.category)) {
        fail(400, 'invalid_record', `${label}.category 必须是 ${attendanceCategories.join(', ')} 之一`);
    }
    if (!Number.isInteger(result.minutes) || result.minutes <= 0) {
        fail(400, 'invalid_record', `${label}.minutes 必须是正整数`);
    }
    if (!Number.isInteger(result.revision) || result.revision <= 0) {
        fail(400, 'invalid_record', `${label}.revision 必须是正整数`);
    }
    return result;
}

export function validateExamRecord(record, label = 'exam') {
    requireKeys(record, examFields, label);
    const result = { ...record };
    for (const field of ['id', 'learner', 'academy', 'skill', 'course']) {
        if (typeof result[field] !== 'string' || result[field].trim() === '') {
            fail(400, 'invalid_record', `${label}.${field} 必须是非空字符串`);
        }
    }
    if (!examSkills.includes(result.skill)) {
        fail(400, 'invalid_record', `${label}.skill 必须是 ${examSkills.join(', ')} 之一`);
    }
    if (typeof result.score !== 'number' || !Number.isFinite(result.score) || result.score < 0 || result.score > 100) {
        fail(400, 'invalid_record', `${label}.score 必须是 0-100 的数值`);
    }
    return result;
}

/** Resolve an ID against the read-only source stream, requiring an exact match when inline values are given. */
export function resolveAttendance(dataset, reference) {
    if (typeof reference === 'string') {
        const row = dataset.maps.attendance.get(reference);
        if (!row) {
            fail(404, 'attendance_not_found', `课时记录 ${reference} 不存在`);
        }
        return { ...row, sourceId: row.id };
    }
    const record = validateAttendanceRecord(reference);
    const source = dataset.maps.attendance.get(record.id);
    if (source) {
        for (const field of attendanceFields) {
            if (source[field] !== record[field]) {
                fail(409, 'source_mismatch', `提交的 ${record.id} 与机构原始记录不一致`, {
                    field,
                    source: source[field],
                    submitted: record[field]
                });
            }
        }
        return { ...source, sourceId: source.id };
    }
    return { ...record, sourceId: record.id };
}

export function resolveExam(dataset, reference) {
    if (typeof reference === 'string') {
        const row = dataset.maps.exams.get(reference);
        if (!row) {
            fail(404, 'exam_not_found', `考试记录 ${reference} 不存在`);
        }
        return { ...row, sourceId: row.id };
    }
    const record = validateExamRecord(reference);
    const source = dataset.maps.exams.get(record.id);
    if (source) {
        for (const field of examFields) {
            if (source[field] !== record[field]) {
                fail(409, 'source_mismatch', `提交的 ${record.id} 与机构原始记录不一致`, {
                    field,
                    source: source[field],
                    submitted: record[field]
                });
            }
        }
        return { ...source, sourceId: source.id };
    }
    return { ...record, sourceId: record.id };
}

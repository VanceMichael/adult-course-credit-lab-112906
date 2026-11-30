import { timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.mjs';

export const demoIdentities = Object.freeze({
    'academic-token': { role: 'academic', id: 'office-1', name: '教务办公室' },
    'learner-a-token': { role: 'learner', id: 'person-a', name: '学员 A' },
    'learner-b-token': { role: 'learner', id: 'person-b', name: '学员 B' },
    'academy-q-token': { role: 'academy', id: 'school-q', name: '合作校 Q' },
    'academy-v-token': { role: 'academy', id: 'school-v', name: '合作校 V' },
    'teacher-1-token': { role: 'teacher', id: 'teacher-1', name: '教师 1', classes: ['class-1', 'class-3'] },
    'teacher-2-token': { role: 'teacher', id: 'teacher-2', name: '教师 2', classes: ['class-2'] }
});

const roles = new Set(['academic', 'learner', 'academy', 'teacher']);

function normalizeIdentity(token, value) {
    if (!value || typeof value !== 'object') {
        throw new Error(`identity ${token} 必须是对象`);
    }
    if (!roles.has(value.role)) {
        throw new Error(`identity ${token} 的 role 无效`);
    }
    if (typeof value.id !== 'string' || value.id.length === 0) {
        throw new Error(`identity ${token} 缺少 id`);
    }
    const result = { role: value.role, id: value.id, name: value.name ?? value.id };
    if (value.role === 'teacher') {
        if (!Array.isArray(value.classes) || value.classes.some(item => typeof item !== 'string')) {
            throw new Error(`教师 identity ${token} 必须声明 classes`);
        }
        result.classes = [...new Set(value.classes)];
    }
    return result;
}

export function parseIdentities(raw, source = 'RECORDS_IDENTITIES') {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`${source} 不是合法 JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${source} 必须是 token 到身份的对象`);
    }
    const identities = new Map();
    for (const [token, value] of Object.entries(parsed)) {
        if (typeof token !== 'string' || token.length < 8) {
            throw new Error(`${source} 中的 token 至少需要 8 个字符`);
        }
        identities.set(token, normalizeIdentity(token, value));
    }
    if (identities.size === 0) {
        throw new Error(`${source} 不能为空`);
    }
    return identities;
}

function safeEqual(left, right) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
}

export function createAuthenticator(identities = new Map(Object.entries(demoIdentities))) {
    const tokens = [...identities.keys()];

    return function authenticate(request) {
        const header = request.headers.authorization;
        if (!header) {
            throw new HttpError(401, 'authentication_required', '需要 Authorization: Bearer <token>');
        }
        const match = /^Bearer\s+(.+)$/i.exec(header.trim());
        if (!match) {
            throw new HttpError(401, 'invalid_authorization', 'Authorization 必须使用 Bearer 方案');
        }
        const presented = match[1].trim();
        let found;
        for (const token of tokens) {
            if (safeEqual(token, presented)) {
                found = token;
            }
        }
        if (!found) {
            throw new HttpError(401, 'invalid_token', '身份令牌无效');
        }
        return identities.get(found);
    };
}

export function hasRole(actor, ...allowed) {
    return allowed.includes(actor.role);
}

export function teachClass(actor, classId) {
    return actor.role === 'teacher' && actor.classes.includes(classId);
}

const demoKey = 'choir-pages-demo-v1';
const demoCodeAlphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

async function demoFetch(url, options = {}) {
  const route = url.replace(/^\/api\//, '');
  const payload = options.body ? JSON.parse(options.body) : null;
  const auth = new Headers(options.headers).get('Authorization');
  const token = auth?.replace(/^Bearer /, '');
  const seed = window.choirDemo;
  const state = JSON.parse(localStorage.getItem(demoKey)) || structuredClone(seed.state);
  state.codes ??= { ...seed.state.codes };
  function newCode() {
    let code;
    do {
      const random = crypto.getRandomValues(new Uint8Array(6));
      code = Array.from(random, value => demoCodeAlphabet[value % demoCodeAlphabet.length]).join('');
    } while (Object.values(state.codes).includes(code) || Object.values(seed.state.codes).includes(code));
    return code;
  }
  let codesMigrated = false;
  for (const [index, applicant] of seed.applicants.entries()) {
    const code = state.codes[applicant.id];
    if (typeof code === 'string' && code.length !== 6) {
      const original = 'ABCDEFGHJKLMNPQ' + demoCodeAlphabet[index];
      state.codes[applicant.id] = code === original ? seed.state.codes[applicant.id] : newCode();
      codesMigrated = true;
    }
  }
  if (codesMigrated) localStorage.setItem(demoKey, JSON.stringify(state));
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  const error = (message, status = 400) => reply({ error: message }, status);
  function save(data) {
    localStorage.setItem(demoKey, JSON.stringify(state));
    return reply(data);
  }
  const judgeCount = state.judgeCount ?? 3;
  const slots = Array.from({ length: judgeCount }, (_, i) => ({ id: i + 1, taken: false }));
  const judges = slots.map(({ id }) => ({ id, name: state.judges[id] || '展示考官 ' + id }));
  const summarize = person => {
    const reviews = judges.flatMap(judge => {
      const review = state.reviews[person.id + ':' + judge.id];
      return review ? [{ judge: judge.id, ...review }] : [];
    });
    const means = reviews.length ? seed.items.map((_, i) =>
      reviews.reduce((sum, review) => sum + review.scores[i], 0) / reviews.length) : null;
    return { id: person.id, name: person.name, reviews, means,
      total: means?.reduce((sum, value) => sum + value, 0) ?? null };
  };

  if (route === 'config') return reply({ slots, items: seed.items, notes: seed.notes, max: 10, demo: true, staticDemo: true });
  if (route === 'join' && slots.some(slot => slot.id === payload.id) && payload.name.trim()) {
    state.judges[payload.id] = payload.name.trim();
    return save({ token: 'judge-' + payload.id });
  }
  if (route === 'queue' && !payload) return reply(state.queues);
  if (route === 'applicant') {
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const person = seed.applicants.find(applicant => code && state.codes[applicant.id] === code);
    if (!person) return error('驗證碼無效。請確認輸入內容，或向招生工作人員查詢。', 401);
    return reply({ id: person.id, name: person.name, answers: person.answers });
  }
  if (route === 'applicant-code') {
    if (token !== 'demo') return error('展示管理密碼為 demo。', 401);
    const person = seed.applicants.find(applicant => applicant.id === payload?.applicant);
    if (!person) return error('名單中找不到這位應試者。', 404);
    const result = { id: person.id, name: person.name, code: state.codes[person.id] ?? null };
    if (payload.action === 'lookup') return reply(result);
    if (payload.action === 'issue') {
      result.code = newCode();
    } else if (payload.action === 'revoke') {
      result.code = null;
    } else {
      return error('請選擇有效的驗證碼操作。');
    }
    state.codes[person.id] = result.code;
    return save(result);
  }
  if (route === 'results' || route === 'queue' || route === 'judge-slots') {
    if (token !== 'demo') return error('展示管理密碼為 demo。', 401);
    if (route === 'results') return reply({ judges, applicants: seed.applicants.map(summarize), queues: state.queues, judgeCount });
    if (route === 'judge-slots') {
      const count = payload?.count;
      if (!Number.isInteger(count) || count < 1 || count > 99) return error('考官名額須為 1 至 99 位。');
      const used = Math.max(0, ...Object.keys(state.judges).map(Number),
        ...Object.keys(state.reviews).map(key => Number(key.split(':')[1])));
      if (used > count) return error(used + ' 號考官已登記或已有評分，請保留其名額。', 409);
      state.judgeCount = count;
      return save({ count });
    }
    const queue = state.queues[payload.stage];
    if (!queue) return error('請選擇關卡。');
    if (payload.current != null && payload.current === payload.next) return error('目前與下一個號碼須不同。');
    state.queues[payload.stage] = { current: payload.current, next: payload.next };
    return save(state.queues[payload.stage]);
  }
  const judge = judges.find(person => token === 'judge-' + person.id);
  if (!judge || !state.judges[judge.id]) return error('請先登記考官。', 401);
  if (route === 'roster') return reply({ judge, applicants: seed.applicants.map(person => ({
    ...person, review: state.reviews[person.id + ':' + judge.id] || null,
  })) });
  if (route === 'review') {
    state.reviews[payload.applicant + ':' + judge.id] = {
      scores: payload.scores, notes: payload.notes, updated: new Date().toISOString().slice(0, 19).replace('T', ' '),
    };
    return save({ ok: true });
  }
  if (route.startsWith('photos/')) {
    const id = route.split('/')[1];
    if (payload) {
      state.photos[id] = payload.jpeg;
      return save({ ok: true });
    }
    const jpeg = state.photos[id];
    if (jpeg) return new Response(Uint8Array.from(atob(jpeg), c => c.charCodeAt(0)), {
      headers: { 'Content-Type': 'image/jpeg' },
    });
    return error('尚未上傳大頭照。', 404);
  }
  return error('此功能限正式伺服器。', 404);
}

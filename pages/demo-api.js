const demoKey = 'choir-pages-demo-v1';

async function demoFetch(url, options = {}) {
  const route = url.replace(/^\/api\//, '');
  const payload = options.body ? JSON.parse(options.body) : null;
  const auth = new Headers(options.headers).get('Authorization');
  const token = auth?.replace(/^Bearer /, '');
  const seed = window.choirDemo;
  const state = JSON.parse(localStorage.getItem(demoKey)) || structuredClone(seed.state);
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  const error = (message, status = 400) => reply({ error: message }, status);
  function save(data) {
    localStorage.setItem(demoKey, JSON.stringify(state));
    return reply(data);
  }
  async function photoResponse(jpeg) {
    if (!jpeg) return error('尚未上傳照片。', 404);
    const bytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const etag = '"' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') + '"';
    if (new Headers(options.headers).get('If-None-Match') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } });
    }
    return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', ETag: etag } });
  }
  const judgeCount = state.judgeCount ?? 3;
  const slots = Array.from({ length: judgeCount }, (_, i) => ({ id: i + 1, taken: false }));
  const judges = slots.map(({ id }) => ({ id, name: state.judges[id] || '展示考官 ' + id }));
  const summarize = person => {
    const reviews = judges.flatMap(judge => {
      const review = state.reviews[person.id + ':' + judge.id];
      return review ? [{ judge: judge.id, ...review, golden: state.goldenChoices?.[judge.id] === person.id }] : [];
    });
    const means = reviews.length ? seed.items.map((_, i) =>
      reviews.reduce((sum, review) => sum + review.scores[i], 0) / reviews.length) : null;
    return { id: person.id, name: person.name, reviews, means,
      total: means?.reduce((sum, value) => sum + value, 0) ?? null };
  };

  if (route === 'config') return reply({ slots, items: seed.items, notes: seed.notes, max: 10, demo: true, staticDemo: true });
  if (route === 'staff-access') {
    return payload?.password === 'demo'
      ? reply({ admin: true, judge: true }) : error('工作人員密碼有誤。', 401);
  }
  if (route === 'join' && slots.some(slot => slot.id === payload?.id) && payload.name?.trim()) {
    if (payload.password !== 'demo') return error('面試官密碼有誤。', 401);
    state.judges[payload.id] = payload.name.trim();
    return save({ token: 'staff-judge-' + payload.id });
  }
  if (route === 'queue' && !payload) return reply(state.queues);
  if (route === 'applicant' && payload) {
    const matchName = value => value.trim().normalize('NFKC').toLowerCase();
    const phone = value => String(value ?? '').normalize('NFKC').replace(/[\s()-]/g, '').replace(/^\+8860?/, '0');
    const entered = phone(payload.phone);
    const matches = seed.applicants.filter(applicant =>
      typeof payload.name === 'string' && matchName(applicant.name) === matchName(payload.name) &&
      /^[0-9]{10}$/.test(entered) && phone(applicant.answers.find(([label]) => label === '聯絡電話')?.[1]) === entered);
    if (matches.length !== 1) return error('姓名或手機號碼不符。請使用報名時填寫的資料。', 401);
    const { id } = matches[0];
    const applicantToken = crypto.randomUUID();
    sessionStorage.setItem('choir-demo-applicant', JSON.stringify({ token: applicantToken, id }));
    return reply({ id, token: applicantToken });
  }
  if (['applicant', 'applicant-session', 'applicant-logout', 'applicant-photo'].includes(route)) {
    const session = JSON.parse(sessionStorage.getItem('choir-demo-applicant'));
    const person = session?.token === token && seed.applicants.find(applicant => applicant.id === session.id);
    if (route === 'applicant-logout') {
      if (person) sessionStorage.removeItem('choir-demo-applicant');
      return reply({ ok: true });
    }
    if (!person) return error('請重新登入面試者專區。', 401);
    if (route === 'applicant-photo') {
      if (payload) {
        state.submittedPhotos ??= {};
        state.submittedPhotos[person.id] = payload.jpeg;
        state.photos[person.id] = payload.jpeg;
        return save({ ok: true });
      }
      return photoResponse(state.submittedPhotos?.[person.id]);
    }
    if (route === 'applicant-session') return reply({ id: person.id });
    return reply({ id: person.id, name: person.name, answers: person.answers });
  }
  if (route === 'results' || route === 'results-unlock' || route === 'queue' || route === 'judge-slots') {
    if (token !== 'demo') return error('展示管理密碼為 demo。', 401);
    if (route === 'results-unlock') {
      if (payload?.finished !== true) return error('請先確認本場測試已結束。');
      if (payload.password !== 'demo-results') return error('評分總表密碼有誤。', 403);
      const key = crypto.randomUUID();
      sessionStorage.setItem('choir-demo-results-token', key);
      return reply({ token: key });
    }
    if (route === 'results') {
      const key = new Headers(options.headers).get('X-Results-Token');
      const resultsUnlocked = Boolean(key && sessionStorage.getItem('choir-demo-results-token') === key);
      const admissions = state.admissions ?? {};
      if (options.method === 'POST') {
        if (!resultsUnlocked) return error('請重新解鎖評分總表。', 403);
        if (JSON.stringify(payload?.previous) !== JSON.stringify(admissions)) {
          return error('錄取名單已更新，請重新整理後再編輯。', 409);
        }
        const selected = payload?.admissions;
        const voices = ['Tenor 1', 'Tenor 2', 'Bass 1', 'Bass 2'];
        if (!selected || typeof selected !== 'object' || Array.isArray(selected) ||
            Object.entries(selected).some(([id, voice]) =>
              !seed.applicants.some(person => String(person.id) === id) || !voices.includes(voice))) {
          return error('請確認受試編號並為每位錄取者選擇最終聲部。');
        }
        state.admissions = selected;
        return save({ admissions: selected });
      }
      const applicants = resultsUnlocked ? seed.applicants.map(summarize)
        : seed.applicants.map(({ id, name }) => ({ id, name }));
      return reply({ judges, applicants, queues: state.queues, judgeCount, resultsUnlocked,
        ...(resultsUnlocked ? { admissions } : {}) });
    }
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
  const judge = judges.find(person => token === 'staff-judge-' + person.id);
  if (!judge || !state.judges[judge.id]) return error('請先登記考官。', 401);
  if (route === 'roster') return reply({ judge: { ...judge, goldenApplicant: state.goldenChoices?.[judge.id] ?? null },
    applicants: seed.applicants.map(person => ({
    ...person, review: state.reviews[person.id + ':' + judge.id] || null,
  })) });
  if (route === 'review') {
    if (payload.golden) {
      state.goldenChoices ??= {};
      const existing = state.goldenChoices[judge.id];
      if (existing != null && existing !== payload.applicant) return error('你已使用這場的 Golden 機會。', 409);
      state.goldenChoices[judge.id] = payload.applicant;
    }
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
    return photoResponse(state.photos[id] ?? state.submittedPhotos?.[id]);
  }
  return error('此功能限正式伺服器。', 404);
}

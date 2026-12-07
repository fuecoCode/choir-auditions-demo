const demoKey = 'choir-pages-demo-v1';
const demoEventsKey = 'choir-pages-events-v1';

async function demoFetch(url, options = {}) {
  if (options.method === 'POST' &&
      ['/api/judge-timer', '/api/judge-timer-settings', '/api/join', '/api/judge-logout', '/api/review'].includes(url) &&
      globalThis.navigator?.locks) {
    return navigator.locks.request(demoKey + '-judge', () => demoRequest(url, options));
  }
  return demoRequest(url, options);
}

async function demoRequest(url, options) {
  const route = url.replace(/^\/api\//, '');
  const reviewLogPath = route.match(/^review-log(?:\?before=([1-9][0-9]{0,15}))?$/);
  const payload = options.body ? JSON.parse(options.body) : null;
  const headers = new Headers(options.headers);
  const auth = headers.get('Authorization');
  const token = auth?.replace(/^Bearer /, '');
  const seed = window.choirDemo;
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  const error = (message, status = 400) => reply({ error: message }, status);
  const operationsPasswordError = () => payload?.password === 'demo-results'
    ? null : error('招生操作密碼有誤。', 403);
  const catalog = JSON.parse(localStorage.getItem(demoEventsKey)) ??
    { events: [{ id: 'default', name: '預設場次' }], activeEvent: 'default' };
  const firstEvent = catalog.events.find(event => event.id === 'default');
  if (firstEvent?.name === '原有場次') {
    let name = '預設場次';
    let suffix = 2;
    while (catalog.events.some(event => event.name === name)) name = '預設場次 ' + suffix++;
    firstEvent.name = name;
    localStorage.setItem(demoEventsKey, JSON.stringify(catalog));
  }
  if (route === 'events') {
    if (token !== 'demo') return error('展示管理密碼為 demo。', 401);
    if (options.method !== 'POST') return reply(catalog);
    const passwordError = operationsPasswordError();
    if (passwordError) return passwordError;
    if (payload?.action === 'create') {
      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      if (!name || name.length > 80 || /[\u0000-\u001f]/.test(payload.name)) return error('場次名稱須為 1 至 80 字。');
      if (catalog.events.some(event => event.name === name)) return error('已有同名場次。', 409);
      const event = { id: crypto.randomUUID(), name };
      catalog.events.push(event);
      localStorage.setItem(demoEventsKey, JSON.stringify(catalog));
      return reply({ event });
    }
    if (payload?.action === 'activate') {
      if (!catalog.events.some(event => event.id === payload.event)) return error('找不到指定的場次。', 404);
      if (catalog.activeEvent !== payload.previous) return error('目前場次已切換，請重新整理後再操作。', 409);
      catalog.activeEvent = payload.event;
      localStorage.setItem(demoEventsKey, JSON.stringify(catalog));
      return reply({ activeEvent: catalog.activeEvent });
    }
    return error('請選擇場次操作。');
  }
  const event = catalog.events.find(event => event.id === catalog.activeEvent);
  const original = event.id === 'default';
  const stateKey = original ? demoKey : demoKey + '-' + event.id;
  const applicantsForEvent = original ? seed.applicants : [];
  const state = JSON.parse(localStorage.getItem(stateKey)) ?? (original ? structuredClone(seed.state) :
    { judges: {}, reviews: {}, photos: {}, checkins: {}, queues: {} });
  const expectedEvent = headers.get('X-Choir-Event');
  const eventMatches = expectedEvent === event.id || (original && expectedEvent === null);
  const staleEvent = () => error('目前場次已切換，請重新整理後再操作。', 409);
  function save(data) {
    localStorage.setItem(stateKey, JSON.stringify(state));
    return reply(data);
  }
  const fieldKey = label => label.normalize('NFKC').replace(/\s+/g, '').replace(/^:+|:+$/g, '').toLowerCase();
  const visibility = state.questionnaireVisibility ?? {};
  const fieldVisible = key => Object.hasOwn(visibility, key) ? visibility[key]
    : key !== '時間戳記' && !key.startsWith('可辨識的個人臉照');
  const visibleAnswers = person => person.answers.filter(([label]) => fieldVisible(fieldKey(label)));
  const questionnaireFields = () => {
    const fields = new Map();
    for (const { answers } of applicantsForEvent) {
      for (const [label] of answers) {
        const key = fieldKey(label);
        if (!fields.has(key)) fields.set(key, { key, label, visible: fieldVisible(key) });
      }
    }
    return [...fields.values()];
  };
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
  const checkins = state.checkins ?? seed.state.checkins;
  const queueNumber = id => checkins[id] ?? null;
  const cancelled = id => state.cancelledApplicants?.[id] === true;
  const checkIn = id => {
    const existing = queueNumber(id);
    if (existing != null) return reply({ queueNumber: existing });
    const assigned = Math.max(0, ...Object.values(checkins)) + 1;
    state.checkins = { ...checkins, [id]: assigned };
    return save({ queueNumber: assigned });
  };
  const supplements = state.questionnaireSupplements ?? {};
  const stages = ['interview', 'audition'];
  const timers = Object.fromEntries(stages.map(stage => [stage, state.timers?.[stage] ?? {
    enabled: stage !== 'interview' || state.interviewTimerEnabled !== false,
    endsAt: stage === 'interview' ? state.interviewTimerEndsAt ?? 0 : 0,
    durationSeconds: 300,
  }]));
  function timerStatus(judge, now = Date.now()) {
    const { enabled, endsAt, durationSeconds, pausedMs = 0, ownerNumber = null } = timers[judge.stage];
    return { enabled, endsAt, durationSeconds, pausedMs, ownerNumber, serverNow: now,
      canControl: ownerNumber == null || ownerNumber === judge.id };
  }
  const queuePreviewLimit = 5;
  const stageQueue = stage => {
    const { current = null, revision = 0, calls = 0, completed = [], skipped = {}, undo = null } = state.queues[stage] ?? {};
    return { current, revision, calls, completed, skipped, undo };
  };
  const waitingPeople = () => applicantsForEvent.filter(({ id }) => queueNumber(id) != null && !cancelled(id))
    .map(({ id, name }) => ({ id, name, number: queueNumber(id) })).sort((a, b) => a.number - b.number);
  const nextPerson = (people, { current, calls, completed, skipped }) => {
    const returning = people.filter(({ id }) => id !== current && skipped[id] != null)
      .sort((a, b) => skipped[a.id] - skipped[b.id] || a.number - b.number);
    const firstReturn = returning[0];
    if (firstReturn && skipped[firstReturn.id] <= calls) return firstReturn;
    return people.find(({ id }) => id !== current && !completed.includes(id) && !Object.hasOwn(skipped, id))
      ?? firstReturn;
  };
  function queuePreview(people, queue) {
    let candidates = people;
    const projected = { ...queue };
    const waiting = [];
    while (waiting.length < queuePreviewLimit) {
      const next = nextPerson(candidates, projected);
      if (!next) break;
      waiting.push(next);
      candidates = candidates.filter(person => person.id !== next.id);
      projected.calls++;
    }
    return waiting;
  }
  function queueStatus(publicView = false) {
    const people = waitingPeople();
    return Object.fromEntries(stages.map(stage => {
      const queue = stageQueue(stage);
      const current = people.find(({ id }) => id === queue.current) ?? null;
      const waiting = queuePreview(people, queue);
      const next = waiting[0] ?? null;
      return [stage, publicView ? {
        current: current?.number ?? null, next: next?.number ?? null, waiting: waiting.map(person => person.number),
      } : {
        current, next, waiting, revision: queue.revision, undoAction: queue.undo?.action ?? null,
        rejoinable: people.filter(({ id }) => id !== queue.current &&
          (queue.completed.includes(id) || Object.hasOwn(queue.skipped, id))),
        skipped: people.filter(({ id }) => Object.hasOwn(queue.skipped, id)).map(person => ({
          ...person, remaining: queue.skipped[person.id] == null ? null : Math.max(0, queue.skipped[person.id] - queue.calls),
        })),
      }];
    }));
  }
  const judgeCount = state.judgeCount ?? 3;
  const interviewCount = state.interviewCount ?? 0;
  const judgeKey = ({ stage, id }) => stage === 'interview' ? 'interview-' + id : String(id);
  const slotTaken = key => Boolean(state.judges[key]) && state.judgeTokens?.[key] !== '';
  const slots = [['audition', judgeCount], ['interview', interviewCount]].flatMap(([stage, count]) =>
    Array.from({ length: count }, (_, i) => {
      const id = i + 1;
      const key = judgeKey({ stage, id });
      return { stage, id, registered: Boolean(state.judges[key]), taken: slotTaken(key) };
    }));
  const judges = slots.filter(slot => slot.stage === 'audition' || state.judges[judgeKey(slot)])
    .map(({ stage, id }) => ({ stage, id, name: state.judges[judgeKey({ stage, id })] || '展示考官 ' + id }));
  const updatedAt = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const summarize = person => {
    const reviews = judges.filter(judge => judge.stage === 'audition').flatMap(judge => {
      const review = state.reviews[person.id + ':' + judge.id];
      return review ? [{ judge: judge.id, ...review, golden: state.goldenChoices?.[judge.id] === person.id }] : [];
    });
    const means = reviews.length ? seed.items.map((_, i) =>
      reviews.reduce((sum, review) => sum + review.scores[i], 0) / reviews.length) : null;
    return { id: person.id, name: person.name, queueNumber: queueNumber(person.id), cancelled: cancelled(person.id), reviews, means,
      goldenCount: Object.values(state.goldenChoices ?? {}).filter(applicant => applicant === person.id).length,
      total: means?.reduce((sum, value) => sum + value, 0) ?? null };
  };

  if (route === 'config') return reply({ slots, items: seed.items, notes: seed.notes, max: 10, demo: true, staticDemo: true, event });
  if (route === 'staff-access') {
    return payload?.password === 'demo'
      ? reply({ admin: true, judge: true }) : error('工作人員密碼有誤。', 401);
  }
  if (route === 'join') {
    if (!eventMatches) return staleEvent();
    const stage = payload?.stage ?? 'audition';
    if (!slots.some(slot => slot.stage === stage && slot.id === payload?.id) ||
        typeof payload.name !== 'string' || !payload.name.trim() || payload.name.trim().length > 40) {
      return error('請選擇考官類型、編號並填寫姓名。');
    }
    if (payload.password !== 'demo') return error('面試官密碼有誤。', 401);
    const key = judgeKey({ stage, id: payload.id });
    const name = payload.name.trim();
    if (slotTaken(key) || (state.judges[key] && state.judges[key] !== name)) {
      return error('此編號已使用，或姓名與原登記不符。', 409);
    }
    state.judges[key] = name;
    state.judgeTokens ??= {};
    const newToken = 'staff-judge-' + event.id + ':' + key + ':' + crypto.randomUUID();
    state.judgeTokens[key] = newToken;
    return save({ token: newToken });
  }
  if (route === 'queue' && options.method !== 'POST') return reply({ ...queueStatus(true), event });
  if (route === 'applicant' && payload) {
    const matchName = value => value.trim().normalize('NFKC').toLowerCase();
    const phone = value => String(value ?? '').normalize('NFKC').replace(/[\s()-]/g, '').replace(/^\+8860?/, '0');
    const entered = phone(payload.phone);
    const matches = applicantsForEvent.filter(applicant =>
      typeof payload.name === 'string' && matchName(applicant.name) === matchName(payload.name) &&
      /^[0-9]{10}$/.test(entered) && phone(applicant.answers.find(([label]) => label === '聯絡電話')?.[1]) === entered);
    if (matches.length !== 1) return error('姓名或手機號碼不符。請使用報名時填寫的資料。', 401);
    const { id } = matches[0];
    const applicantToken = crypto.randomUUID();
    sessionStorage.setItem('choir-demo-applicant', JSON.stringify({ token: applicantToken, id, event: event.id }));
    return reply({ id, token: applicantToken });
  }
  if (['applicant', 'applicant-session', 'applicant-logout', 'applicant-photo', 'applicant-check-in', 'applicant-supplement'].includes(route)) {
    const session = JSON.parse(sessionStorage.getItem('choir-demo-applicant'));
    const person = session?.token === token && (session.event ?? 'default') === event.id &&
      applicantsForEvent.find(applicant => applicant.id === session.id);
    if (route === 'applicant-logout') {
      if (person) sessionStorage.removeItem('choir-demo-applicant');
      return reply({ ok: true });
    }
    if (!person) return error('請重新登入面試者專區。', 401);
    if (route === 'applicant-supplement' && options.method === 'POST') {
      const { supplement, previous } = payload ?? {};
      if (typeof supplement !== 'string' || Array.from(supplement).length > 2000 || supplement.includes('\0')) {
        return error('補充說明最多 2,000 字。');
      }
      if (typeof previous !== 'string') return error('請重新載入問卷後再儲存。');
      const content = supplement.trim();
      const saved = supplements[person.id] ?? '';
      if (saved !== previous && saved !== content) {
        return error('補充說明已在其他頁面更新，請重新載入問卷後再儲存。', 409);
      }
      if (content) supplements[person.id] = content;
      else delete supplements[person.id];
      state.questionnaireSupplements = supplements;
      return save({ supplement: content });
    }
    if (route === 'applicant-photo') {
      if (payload) {
        state.submittedPhotos ??= {};
        state.submittedPhotos[person.id] = payload.jpeg;
        state.photos[person.id] = payload.jpeg;
        return save({ ok: true });
      }
      return photoResponse(state.submittedPhotos?.[person.id]);
    }
    if (route === 'applicant-check-in' && options.method === 'POST') {
      if (cancelled(person.id)) return reply({ cancelled: true, queueNumber: queueNumber(person.id) });
      return checkIn(person.id);
    }
    const status = { id: person.id, queueNumber: queueNumber(person.id), cancelled: cancelled(person.id) };
    if (route === 'applicant-session') return reply({ ...status, event });
    return reply({ ...status, name: person.name, answers: visibleAnswers(person), supplement: supplements[person.id] ?? '', event });
  }
  const questionnaire = route.match(/^staff-questionnaire\/([1-9][0-9]{0,8})(\/photo)?$/);
  if (questionnaire || reviewLogPath || ['results', 'results-status', 'results-unlock', 'results-lock', 'queue', 'judge-slots', 'questionnaire-fields',
    'queue-control', 'applicant-status', 'staff-check-in', 'judge-timer-settings'].includes(route)) {
    if (token !== 'demo') return error('展示管理密碼為 demo。', 401);
    if (!eventMatches) return staleEvent();
    if (route === 'judge-timer-settings' && options.method === 'POST') {
      const { stage, enabled } = payload;
      if (!stages.includes(stage) || typeof enabled !== 'boolean') return error('請提供計時器的開關狀態。');
      timers[stage].enabled = enabled;
      if (!enabled) Object.assign(timers[stage], { endsAt: 0, pausedMs: 0, ownerNumber: null });
      state.timers = timers;
      return save({ enabled });
    }
    if (route === 'queue-control' && options.method !== 'POST') return reply(queueStatus());
    if (route === 'staff-check-in' && options.method === 'POST') {
      const applicant = payload?.applicant;
      if (!Number.isInteger(applicant) || applicant < 1 || applicant > 999_999_999) {
        return error('請提供有效的應試者。');
      }
      if (!applicantsForEvent.some(({ id }) => id === applicant)) return error('名單中找不到這位應試者。', 404);
      if (cancelled(applicant)) return error('這位應試者已取消面試，請先恢復面試。', 409);
      return checkIn(applicant);
    }
    if (route === 'applicant-status' && options.method === 'POST') {
      const { applicant, cancelled: isCancelled } = payload ?? {};
      if (!Number.isInteger(applicant) || typeof isCancelled !== 'boolean') return error('請提供有效的應試者及狀態。');
      if (!applicantsForEvent.some(({ id }) => id === applicant)) return error('名單中找不到這位應試者。', 404);
      state.cancelledApplicants ??= {};
      if (isCancelled) {
        state.cancelledApplicants[applicant] = true;
        for (const stage of stages) {
          const queue = stageQueue(stage);
          if (queue.current === applicant) {
            state.queues[stage] = { ...queue, current: null, undo: null, revision: queue.revision + 1 };
          }
        }
      } else delete state.cancelledApplicants[applicant];
      return save({ cancelled: isCancelled });
    }
    if (questionnaire) {
      if (options.method === 'POST') return error('操作有誤。');
      if (questionnaire[2]) return photoResponse(state.photos[questionnaire[1]] ?? state.submittedPhotos?.[questionnaire[1]]);
      const person = applicantsForEvent.find(applicant => applicant.id === Number(questionnaire[1]));
      return person ? reply({ ...person, answers: visibleAnswers(person), supplement: supplements[person.id] ?? '' })
        : error('找不到這位應試者。', 404);
    }
    if (route === 'questionnaire-fields' && options.method === 'POST') {
      const changes = payload?.visibility;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
          Object.values(changes).some(visible => typeof visible !== 'boolean')) {
        return error('問卷欄位顯示設定格式有誤。');
      }
      const keys = new Set(questionnaireFields().map(field => field.key));
      if (Object.keys(changes).some(key => !keys.has(key))) {
        return error('匯入欄位已更新，請重新整理後再編輯。', 409);
      }
      state.questionnaireVisibility = { ...state.questionnaireVisibility, ...changes };
      return save({ ok: true });
    }
    if (route === 'results-unlock' && options.method === 'POST') {
      if (payload?.finished !== true) return error('請先確認本場測試已結束。');
      const passwordError = operationsPasswordError();
      if (passwordError) return passwordError;
      state.resultsUnlocked = true;
      return save({ resultsUnlocked: true });
    }
    if (route === 'results-lock' && options.method === 'POST') {
      delete state.resultsUnlocked;
      return save({ resultsUnlocked: false });
    }
    const resultsUnlocked = state.resultsUnlocked === true;
    if (reviewLogPath && options.method !== 'POST') {
      if (!resultsUnlocked) return error('請先解鎖評分紀錄。', 403);
      const before = reviewLogPath[1] ? Number(reviewLogPath[1]) : Infinity;
      const rows = (state.reviewLog ?? []).filter(entry => entry.id < before).reverse().slice(0, 51);
      const entries = rows.slice(0, 50);
      return reply({ entries, nextBefore: rows.length > 50 ? entries.at(-1).id : null });
    }
    if (route === 'results-status' && options.method !== 'POST') return reply({ resultsUnlocked });
    if (route === 'results') {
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
              !applicantsForEvent.some(person => String(person.id) === id) || !voices.includes(voice))) {
          return error('請確認受試編號並為每位錄取者選擇最終聲部。');
        }
        state.admissions = selected;
        return save({ admissions: selected });
      }
      const applicants = resultsUnlocked ? applicantsForEvent.map(summarize)
        : applicantsForEvent.map(({ id, name }) => ({ id, name, queueNumber: queueNumber(id), cancelled: cancelled(id) }));
      return reply({ judges, applicants, queues: queueStatus(), judgeCount, interviewCount, resultsUnlocked,
        timerSettings: Object.fromEntries(stages.map(stage => [stage, timers[stage].enabled])),
        questionnaireFields: questionnaireFields(),
        ...(resultsUnlocked ? { admissions, interviewNotes: Object.values(state.interviewNotes ?? {})
          .sort((a, b) => a.applicant - b.applicant || a.judge - b.judge) } : {}) });
    }
    if (route === 'judge-slots') {
      const count = payload?.count;
      const stage = payload?.stage ?? 'audition';
      if (!['audition', 'interview'].includes(stage)) return error('請選擇考官類型。');
      const minimum = stage === 'interview' ? 0 : 1;
      if (!Number.isInteger(count) || count < minimum || count > 99) {
        return error('考官名額須為 ' + minimum + ' 至 99 位。');
      }
      const used = Math.max(0, ...judges.filter(judge => judge.stage === stage && state.judges[judgeKey(judge)])
        .map(judge => judge.id), ...(stage === 'audition'
        ? Object.keys(state.reviews).map(key => Number(key.split(':')[1])) : []));
      if (used > count) return error(used + ' 號考官已登記或已有評分，請保留其名額。', 409);
      if (stage === 'interview') state.interviewCount = count;
      else state.judgeCount = count;
      return save({ count });
    }
    if (route !== 'queue' || options.method !== 'POST') return error('操作有誤。');
    const { stage, action, applicant, revision } = payload ?? {};
    if (!stages.includes(stage)) return error('請選擇面試或試唱。');
    if (!['advance', 'skip', 'return', 'rejoin', 'undo'].includes(action) || !Number.isInteger(revision)) {
      return error('請提供有效的叫號操作。');
    }
    const queue = stageQueue(stage);
    if (queue.revision !== revision) return error('叫號進度已更新，請確認目前號碼後再操作。', 409);
    const people = waitingPeople();
    if (action === 'undo') {
      if (!queue.undo) return error('目前沒有可撤銷的叫號操作。', 409);
      const { current, calls, completed, skipped } = queue.undo;
      state.queues[stage] = {
        current: people.some(person => person.id === current) ? current : null,
        calls, completed, skipped, revision: queue.revision + 1, undo: null,
      };
      return save(queueStatus());
    }
    queue.undo = { action, current: queue.current, calls: queue.calls,
      completed: [...queue.completed], skipped: { ...queue.skipped } };
    if (action === 'return' || action === 'rejoin') {
      if (applicant === queue.current || !people.some(({ id }) => id === applicant)) {
        return error('這位應試者目前無法加入佇列。', 409);
      }
      if (action === 'rejoin') {
        if (!queue.completed.includes(applicant) && !Object.hasOwn(queue.skipped, applicant)) {
          return error('這位應試者已在候位佇列。', 409);
        }
        queue.completed = queue.completed.filter(id => id !== applicant);
        delete queue.skipped[applicant];
      } else if (queue.skipped[applicant] === null) {
        queue.skipped[applicant] = queue.calls + 2;
      } else {
        return error('這位應試者目前無須確認回場。', 409);
      }
    } else {
      const current = people.find(({ id }) => id === queue.current);
      const next = nextPerson(people, queue);
      if (action === 'skip') {
        if (!current) return error('目前沒有可過號的應試者。', 409);
        queue.skipped[current.id] = null;
      } else if (current) queue.completed.push(current.id);
      else if (!next) return error('目前沒有可叫號的應試者。', 409);
      queue.current = next?.id ?? null;
      if (next) {
        delete queue.skipped[next.id];
        queue.calls++;
      }
    }
    queue.revision++;
    state.queues[stage] = queue;
    return save(queueStatus());
  }
  if (['judge-live', 'judge-timer', 'golden', 'judge-logout'].includes(route) && !eventMatches) return staleEvent();
  const judge = judges.find(person => {
    const key = judgeKey(person);
    if (!slotTaken(key)) return false;
    if (state.judgeTokens?.[key]) return token === state.judgeTokens[key];
    return token === 'staff-judge-' + event.id + ':' + key || (original && token === 'staff-judge-' + key);
  });
  if (!judge) return error('請先登記考官。', 401);
  if (route === 'judge-logout' && options.method === 'POST') {
    if (payload?.stage !== judge.stage) return error('請從已報到的考官入口登出。', 403);
    state.judgeTokens ??= {};
    state.judgeTokens[judgeKey(judge)] = '';
    return save({ ok: true });
  }
  if (route === 'judge-live' && options.method !== 'POST') {
    const now = Date.now();
    return reply({ ...queueStatus(true), supplements,
      timers: { [judge.stage]: timerStatus(judge, now) } });
  }
  if (route === 'judge-timer' && options.method === 'POST') {
    const { stage, durationSeconds, start } = payload;
    const action = 'action' in payload ? payload.action : typeof start === 'boolean' ? (start ? 'start' : 'save') : null;
    if (!stages.includes(stage) || !['start', 'save', 'pause', 'resume', 'reset'].includes(action)) {
      return error('計時器操作有誤。');
    }
    if (['start', 'save'].includes(action) && (!Number.isInteger(durationSeconds) ||
        durationSeconds < 1 || durationSeconds > 5999)) return error('請設定 1 秒至 99 分 59 秒的計時長度。');
    if (stage !== judge.stage) return error('請使用這組計時器對應的考官入口。', 403);
    const timer = timers[stage];
    if (!timer.enabled) return error('這組計時器已關閉。', 409);
    const now = Date.now();
    const running = timer.endsAt > now;
    const startingNew = action === 'start' && !running && !timer.pausedMs;
    if (timer.ownerNumber != null && timer.ownerNumber !== judge.id && !startingNew) {
      return error('只有開始這一輪的考官可以操作計時器。', 403);
    }
    if (action === 'reset') Object.assign(timer, { endsAt: 0, pausedMs: 0, ownerNumber: null });
    else if (action === 'pause' && running) Object.assign(timer, { endsAt: 0, pausedMs: timer.endsAt - now });
    else if (action === 'resume' && timer.pausedMs) Object.assign(timer, { endsAt: now + timer.pausedMs, pausedMs: 0 });
    else if (['start', 'save'].includes(action)) {
      if (!running && !timer.pausedMs) Object.assign(timer, {
        durationSeconds, endsAt: startingNew ? now + durationSeconds * 1000 : 0,
        ownerNumber: startingNew ? judge.id : null,
      });
      else if (action === 'save') return error('請在本輪結束或重置後修改時間。', 409);
    }
    state.timers = timers;
    return save(timerStatus(judge, now));
  }
  const interview = judge.stage === 'interview';
  if (route === 'roster') return reply({
    judge: { ...judge, goldenApplicant: interview ? null : state.goldenChoices?.[judge.id] ?? null },
    applicants: applicantsForEvent.map(person => {
      const key = person.id + ':' + judge.id;
      const note = state.interviewNotes?.[key]?.note;
      return { ...person, answers: visibleAnswers(person), queueNumber: queueNumber(person.id), cancelled: cancelled(person.id),
        supplement: supplements[person.id] ?? '',
        review: interview ? (note ? { note } : null) : state.reviews[key] ?? null };
    }),
  });
  if (['review', 'interview-note', 'golden'].includes(route) && options.method === 'POST') {
    if (interview !== (route === 'interview-note')) return error('此考官類型無法提交這項紀錄。', 403);
    if (!applicantsForEvent.some(person => person.id === payload?.applicant)) return error('找不到應試者。', 404);
  }
  if (route === 'interview-note') {
    const note = typeof payload.note === 'string' ? payload.note.trim() : '';
    if (!note || note.length > 1000 || note.includes('\0')) return error('請填寫 1 至 1000 字的面談紀錄。');
    state.interviewNotes ??= {};
    state.interviewNotes[payload.applicant + ':' + judge.id] = {
      applicant: payload.applicant, judge: judge.id, note, updated: updatedAt(),
    };
    return save({ ok: true });
  }
  if (route === 'review' && options.method === 'POST') {
    if (!Array.isArray(payload.scores) || payload.scores.length !== seed.items.length ||
        payload.scores.some(score => !Number.isInteger(score) || score < 1 || score > 10)) {
      return error('五項分數都必須填寫 1 至 10 的整數。');
    }
    if (!Array.isArray(payload.notes) || payload.notes.length !== seed.notes.length ||
        payload.notes.some(note => typeof note !== 'string' || note.length > 1000)) {
      return error('每個評語欄位最多 1000 字。');
    }
  }
  if (options.method === 'POST' && (route === 'golden' || (route === 'review' && payload.golden))) {
    state.goldenChoices ??= {};
    const existing = state.goldenChoices[judge.id];
    if (existing != null && existing !== payload.applicant) return error('你已送出本場的 Golden，無法更改。', 409);
    state.goldenChoices[judge.id] = payload.applicant;
    if (route === 'golden') return save({ goldenApplicant: payload.applicant });
  }
  if (route === 'review' && options.method === 'POST') {
    const review = {
      scores: payload.scores, notes: payload.notes, updated: updatedAt(),
    };
    state.reviews[payload.applicant + ':' + judge.id] = review;
    const person = applicantsForEvent.find(({ id }) => id === payload.applicant);
    state.reviewLog ??= [];
    state.reviewLog.push({ id: (state.reviewLog.at(-1)?.id ?? 0) + 1, applicant: person.id,
      applicantName: person.name, judge: judge.id, judgeName: judge.name,
      scores: review.scores, notes: review.notes, submittedAt: review.updated });
    return save({ ok: true });
  }
  if (route.startsWith('photos/')) {
    const id = route.split('/')[1];
    if (payload) {
      if (interview) return error('面談考官只能查看應試者照片。', 403);
      state.photos[id] = payload.jpeg;
      return save({ ok: true });
    }
    return photoResponse(state.photos[id] ?? state.submittedPhotos?.[id]);
  }
  return error('此功能限正式伺服器。', 404);
}

const app = document.querySelector('#app');
const workspace = document.body.dataset.workspace;
const stageParam = new URLSearchParams(location.search).get('stage');
const judgeStage = workspace === 'judge' && ['audition', 'interview'].includes(stageParam) ? stageParam : null;
const judgeTokenKey = 'choir-judge-' + judgeStage;
const passwordStorageKey = 'choir-' + workspace + '-password';
const adminSessionKey = 'choir-admin-session';
const staffNav = document.querySelector('#staff-nav');
let access;
let staffPassword = '';
let config;
let legacyJudgeToken = judgeStage ? localStorage.getItem('choir-judge') : null;
let judgeToken = judgeStage ? localStorage.getItem(judgeTokenKey) || legacyJudgeToken || '' : '';
let adminKey = '';
let resultsStatusTimer;
let adminSection = sessionStorage.getItem('choir-admin-section') || 'results';
let dirty = false;
let noticeTimer;
let viewRequest = 0;
let judgeAlertAudio;
let judgeAlertEnabled = false;

function element(tag, properties = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.flat().filter(child => child != null));
  return node;
}

const heading = (title, subtitle) => element('div', { className: 'page-heading' },
  config.demo ? element('span', { className: 'demo-pill', textContent: '展示模式 · 虛構資料' }) : null,
  element('h1', { textContent: title }),
  [config.event?.name, subtitle].filter(Boolean).length
    ? element('p', { className: 'page-subtitle', textContent: [config.event?.name, subtitle].filter(Boolean).join(' · ') })
    : null);
const fieldGroup = (title, ...children) => element('fieldset', { className: 'review-group stack' },
  element('legend', {}, title), children);
const panel = (...children) => element('section', { className: 'panel' }, children);
const label = (text, control) => element('label', {}, text, control);
const button = (text, onclick, className = '') => element('button', {
  type: 'button', textContent: text, onclick, className,
});
const submit = text => element('button', { type: 'submit', className: 'primary', textContent: text });
const option = (value, text, disabled = false) => element('option', { value, textContent: text, disabled });
const judgeStages = { audition: '試唱', interview: '面試' };
const number = id => String(id).padStart(2, '0');
const queueLabel = person => person?.queueNumber == null ? '尚未報到' : number(person.queueNumber) + ' 號';

async function api(path, token, body, eventId = config?.event?.id, headers = {}) {
  if (token) headers.Authorization = 'Bearer ' + token;
  if (eventId) headers['X-Choir-Event'] = eventId;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

function notify(text) {
  const announcement = document.querySelector('#announcement');
  announcement.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { announcement.textContent = ''; }, 5000);
}

function formWith(action, ...children) {
  const error = element('div', { className: 'error', role: 'alert' });
  const form = element('form', { className: 'stack' }, children, error);
  form.onsubmit = async event => {
    event.preventDefault();
    error.textContent = '';
    const control = event.submitter ?? form.querySelector('[type=submit]:not([hidden])');
    if (control.disabled) return;
    control.disabled = true;
    try { await action(); }
    catch (failure) { error.textContent = failure.message; }
    finally { control.disabled = false; }
  };
  return form;
}

function mayLeave() {
  return !dirty || confirm('變更尚未儲存，要離開嗎？');
}

window.addEventListener('beforeunload', event => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});

async function show() {
  clearTimeout(resultsStatusTimer);
  const request = ++viewRequest;
  if (!access) return showStaffLogin();
  const questionnaire = workspace === 'admin' && location.hash.match(/^#questionnaire\/([1-9][0-9]{0,8})$/);
  dirty = false;
  app.replaceChildren(element('p', {}, '載入中…'));
  try {
    const settings = await api('config');
    if (request !== viewRequest) return;
    config = settings;
    if (workspace === 'admin') {
      if (questionnaire) {
        const person = await api('staff-questionnaire/' + questionnaire[1], adminKey);
        if (request === viewRequest) {
          showStaffQuestionnaire(person);
          watchResultsStatus(request, Boolean(person.results), config.event.id);
        }
        return;
      }
      const sentAt = performance.now();
      const [result, events] = await Promise.all([api('results', adminKey), api('events', adminKey)]);
      if (request === viewRequest) {
        if (events.activeEvent !== config.event.id) throw new Error('目前場次已切換，請重試。');
        const timers = staffTimers(events.activeEvent);
        showResults(result, events, timers.section);
        timers.sync(result.timers, sentAt);
        watchResultsStatus(request, result.resultsUnlocked, events.activeEvent, timers.sync,
          JSON.stringify(result.passwordRequirements ?? {}));
      }
    } else {
      if (!judgeToken) return showJoin();
      const result = await api('roster', judgeToken);
      if (request !== viewRequest) return;
      if (judgeToken === legacyJudgeToken) {
        const key = 'choir-judge-' + result.judge.stage;
        if (!localStorage.getItem(key)) localStorage.setItem(key, judgeToken);
        clearLegacyJudgeToken();
      }
      if (result.judge.stage !== judgeStage) {
        if (localStorage.getItem(judgeTokenKey) === judgeToken) localStorage.removeItem(judgeTokenKey);
        judgeToken = '';
        return showJoin();
      }
      showRoster(result);
    }
  } catch (error) {
    if (request !== viewRequest) return;
    if (error.status === 401) {
      if (workspace === 'admin') return clearStaffSession();
      if (judgeToken === legacyJudgeToken) clearLegacyJudgeToken();
      judgeToken = '';
      localStorage.removeItem(judgeTokenKey);
      return show();
    }
    app.replaceChildren(panel(error.message, button('重試', () => show()),
      questionnaire ? element('a', { href: '#', className: 'action-link' }, '返回招生管理') : null));
  }
}

function questionnaireLink(id, name) {
  return element('a', { href: '#questionnaire/' + id }, name);
}

function showStaffQuestionnaire(person) {
  const title = element('h1', { tabIndex: -1 }, '報名編號 ' + number(person.id) + ' · ' + person.name);
  const photo = photoSection(person, 'staff-questionnaire/' + person.id + '/photo', adminKey,
    { readOnly: true, eventId: config.event.id });
  app.replaceChildren(
    element('a', { href: '#', className: 'back-button' }, '← 返回招生管理'),
    element('div', { className: 'page-heading' }, title, element('p', { className: 'page-subtitle' }, config.event.name)),
    panel(photo), ...(person.results ? staffQuestionnaireResults(person) : []),
    panel(element('h2', {}, '問卷回答'),
      renderQuestionnaire(person.answers, readOnlySupplement(person.supplement))));
  title.focus();
}

function staffQuestionnaireResults(person) {
  const { judges, reviews, goldenCount } = person.results;
  const auditionJudges = judges.filter(judge => judge.stage === 'audition');
  const exclusions = currentScoreExclusions();
  const scores = scoresForResults({ reviews }, exclusions.judges, exclusions.lowest, exclusions.highest);
  const formatScore = score => score?.toFixed(2) ?? '—';
  const summary = panel(element('h2', {}, '試唱評分結果'),
    element('p', {}, '已評考官 ' + reviews.length + '／' + auditionJudges.length +
      ' · 計分份數 ' + scores.countedReviews + ' · Golden 票數 ' + goldenCount),
    exclusions.judges.size || exclusions.lowest || exclusions.highest
      ? element('p', { className: 'muted' }, '已套用評分總表的剔除設定。') : null,
    reviews.length ? dataTable([...config.items, '綜合分數'],
      [[...config.items.map((_, i) => formatScore(scores.means?.[i])), formatScore(scores.total)]])
      : element('p', {}, '尚未收到試唱評分。'));
  const { detail } = judgeReviewDetails(auditionJudges, [{ ...person, reviews }]);
  return [summary, detail];
}

function clearStaffSession() {
  ++viewRequest;
  dirty = false;
  access = null;
  staffPassword = '';
  staffNav.hidden = true;
  adminKey = '';
  sessionStorage.removeItem(passwordStorageKey);
  if (workspace === 'admin') sessionStorage.removeItem(adminSessionKey);
  clearTimeout(resultsStatusTimer);
  showStaffLogin();
}

const staffLogout = document.querySelector('#staff-logout');
staffLogout.onclick = async () => {
  if (!mayLeave()) return;
  if (workspace === 'admin') {
    staffLogout.disabled = true;
    try {
      if (adminKey) await api('staff-logout', adminKey, {});
      clearStaffSession();
    } catch (error) {
      notify(error.message || '目前無法登出，請再試一次。');
    } finally {
      staffLogout.disabled = false;
    }
    return;
  }
  if (!judgeToken || !config) {
    clearStaffSession();
    return;
  }
  const token = judgeToken;
  staffLogout.disabled = true;
  try {
    await api('judge-logout', token, { stage: judgeStage });
  } catch (error) {
    if (error.status !== 401) {
      notify(error.message || '目前無法釋放裝置，請再試一次。');
      return;
    }
  } finally {
    staffLogout.disabled = false;
  }
  if (localStorage.getItem(judgeTokenKey) === token) localStorage.removeItem(judgeTokenKey);
  if (token === legacyJudgeToken) clearLegacyJudgeToken();
  judgeToken = '';
  clearStaffSession();
  notify('已登出並釋放考官裝置');
};

function clearLegacyJudgeToken() {
  if (localStorage.getItem('choir-judge') === legacyJudgeToken) localStorage.removeItem('choir-judge');
  legacyJudgeToken = null;
}

function showJoin() {
  staffLogout.textContent = '登出';
  const title = judgeStages[judgeStage] + '考官報到';
  const eventId = config.event.id;
  const select = element('select', { required: true });
  const summary = element('p', { className: 'muted judge-slot-summary', role: 'status' });
  const name = element('input', { required: true, maxLength: 40, autocomplete: 'name', placeholder: '請輸入姓名' });
  const nameHint = element('small', { id: 'judge-name-hint', className: 'muted', hidden: true });
  const nameField = element('div', {}, label('姓名', name), nameHint);
  const join = submit('進入應試名單');
  name.setAttribute('aria-describedby', nameHint.id);
  let refreshRequest = 0;
  let currentSlots;
  const form = formWith(async () => {
    let result;
    try {
      result = await api('join', '', {
        stage: judgeStage, id: Number(select.value), name: name.value, password: staffPassword,
      }, eventId);
    } catch (error) {
      if (error.status === 409) await refreshSlots();
      throw error;
    }
    judgeToken = result.token;
    localStorage.setItem(judgeTokenKey, judgeToken);
    await show();
  }, label('考官編號', select), nameField, join);
  const card = panel(summary, form);
  card.classList.add('narrow');
  select.onchange = updateNameHint;

  function updateNameHint() {
    const useRegisteredName = select.selectedOptions[0]?.dataset.registered === 'true';
    name.placeholder = useRegisteredName ? '請輸入原登記姓名' : '請輸入姓名';
    nameHint.hidden = !useRegisteredName;
    nameHint.textContent = useRegisteredName ? '此編號已登記，須輸入與原登記完全相同的姓名。' : '';
  }

  function renderSlots(allSlots) {
    const slots = allSlots.filter(slot => slot.stage === judgeStage).sort((a, b) => a.id - b.id);
    const signature = JSON.stringify(slots.map(({ id, registered, taken }) => [id, registered, taken]));
    if (signature === currentSlots) return;
    currentSlots = signature;
    const available = slots.filter(slot => !slot.taken);
    const selection = select.value;
    select.replaceChildren(option('', '請選擇考官編號'),
      ...slots.map(slot => {
        const status = slot.taken ? '裝置使用中' : slot.registered ? '已登記，須輸入原姓名' : '未登記';
        const item = option(slot.id, number(slot.id) + ' 號考官（' + status + '）', slot.taken);
        item.dataset.registered = String(Boolean(slot.registered));
        return item;
      }));
    select.value = available.some(slot => String(slot.id) === selection) ? selection : '';
    updateNameHint();
    form.hidden = !slots.length;
    join.hidden = nameField.hidden = !available.length;
    summary.hidden = Boolean(available.length);
    summary.textContent = !slots.length ? '請等招生管理人員設定考官名額。' :
      available.length ? '' : '所有考官裝置都在使用中，請等裝置釋放。';
  }

  async function refreshSlots() {
    const request = ++refreshRequest;
    try {
      const settings = await api('config');
      if (!card.isConnected || request !== refreshRequest) return;
      if (settings.event.id !== eventId) {
        void show();
        return;
      }
      renderSlots(settings.slots);
    } catch {
      // Keep the last visible list. The server still checks the slot when joining.
    }
  }

  async function pollSlots() {
    if (!card.isConnected) return;
    await refreshSlots();
    if (card.isConnected) setTimeout(pollSlots, 5000);
  }

  renderSlots(config.slots);
  app.replaceChildren(heading(title), card);
  setTimeout(pollSlots, 5000);
}

function judgeLabel(judge) {
  return judgeStages[judge.stage] + ' ' + number(judge.id) + ' 號考官 · ' + judge.name;
}

const timerStages = { interview: '面試', audition: '試唱' };

function timerClock(timer, localDeadline) {
  const paused = Boolean(timer?.pausedMs);
  const remaining = paused ? Math.ceil(timer.pausedMs / 1000) :
    timer?.endsAt ? Math.max(0, Math.ceil((localDeadline - performance.now()) / 1000)) : timer?.durationSeconds ?? 300;
  const running = Boolean(timer?.endsAt && remaining);
  const text = number(Math.floor(remaining / 60)) + ':' + number(remaining % 60);
  const status = paused ? '已暫停' : running ? '計時中' : timer?.endsAt ? '時間到' : '待開始';
  return { paused, remaining, running, text, status };
}

function localTimerDeadline(timer, sentAt) {
  return (sentAt + performance.now()) / 2 + timer.endsAt - timer.serverNow;
}

function judgeTimer(stage, title, token, eventId) {
  const countdown = element('span', { className: 'judge-timer-value', role: 'timer',
    ariaLabel: title + '剩餘時間', textContent: '05:00' });
  const status = element('small', { role: 'status' }, '等待同步');
  const toggle = token ? button('開啟計時器', () => changeTimer({ enabled: !timer?.enabled })) : null;
  if (toggle) toggle.setAttribute('role', 'switch');
  const minutes = element('input', { type: 'number', min: 0, max: 99, step: 1, value: 5, required: true });
  const seconds = element('input', { type: 'number', min: 0, max: 59, step: 1, value: 0, required: true });
  const saveTime = button('儲存時間', () => saveTimeSetting('save'));
  const start = submit('開始計時');
  const pauseResume = button('暫停', () => changeTimer({ action: timer?.pausedMs ? 'resume' : 'pause' }));
  const reset = button('重置', () => changeTimer({ action: 'reset' }));
  const form = element('form', { className: 'judge-timer-form' },
    element('div', { className: 'range' }, label('分鐘', minutes), label('秒', seconds)),
    element('div', { className: 'row' }, saveTime, start));
  const actions = element('div', { className: 'row judge-timer-actions' }, pauseResume, reset);
  const section = element('section', { className: 'judge-timer-section', hidden: !token },
    element('h3', {}, title + '計時器'), element('div', { className: 'judge-timer' }, countdown, status),
    toggle, token ? actions : null, token ? form : null);
  let timer;
  let localDeadline;
  let connected = false;
  let saving = false;
  let edited = false;

  form.oninput = () => { edited = true; };
  form.onsubmit = event => { event.preventDefault(); saveTimeSetting('start'); };

  function render() {
    const { paused, running, text, status: clockStatus } = timerClock(timer, localDeadline);
    const enabled = Boolean(timer?.enabled);
    const message = saving ? '正在同步…' : !connected ? '等待同步' : enabled ? clockStatus : '已關閉';
    const display = enabled ? text : '—';
    if (countdown.textContent !== display) countdown.textContent = display;
    if (status.textContent !== message) status.textContent = message;
    const finished = enabled && clockStatus === '時間到';
    countdown.classList.toggle('is-finished', finished);
    if (toggle) {
      const unavailable = !connected || saving;
      toggle.disabled = unavailable;
      const toggleText = enabled ? '關閉計時器' : '開啟計時器';
      if (toggle.textContent !== toggleText) toggle.textContent = toggleText;
      toggle.setAttribute('aria-checked', String(enabled));
      actions.hidden = form.hidden = !enabled;
      minutes.disabled = seconds.disabled = saveTime.disabled = start.disabled = unavailable || running || paused;
      pauseResume.disabled = unavailable || (!running && !paused);
      pauseResume.textContent = paused ? '繼續' : '暫停';
      reset.disabled = unavailable;
      start.textContent = timer?.endsAt && !running ? '開始下一輪' : '開始計時';
    }
    return { finished, label: enabled ? title + ' ' + text + (paused ? ' · 已暫停' : '') : '' };
  }

  function sync(next, sentAt) {
    connected = Boolean(next);
    if (!next || (timer && next.serverNow < timer.serverNow)) return;
    if (!edited || next.endsAt > next.serverNow || next.pausedMs || !next.enabled) {
      minutes.value = Math.floor(next.durationSeconds / 60);
      seconds.value = next.durationSeconds % 60;
      edited = false;
    }
    timer = next;
    section.hidden = !token && !next.enabled;
    localDeadline = localTimerDeadline(next, sentAt);
  }

  function saveTimeSetting(action) {
    if (!form.reportValidity()) return;
    const durationSeconds = minutes.valueAsNumber * 60 + seconds.valueAsNumber;
    if (durationSeconds < 1) {
      notify('請設定至少 1 秒的計時長度。');
      return;
    }
    changeTimer({ action, durationSeconds });
  }

  async function changeTimer(command) {
    if (saving || !connected) return;
    saving = true;
    render();
    const sentAt = performance.now();
    try {
      const endpoint = 'enabled' in command ? 'judge-timer-settings' : 'judge-timer';
      const next = await api(endpoint, token, { stage, ...command }, eventId);
      edited = false;
      sync(next, sentAt);
      if (section.isConnected && command.action === 'save') notify('已儲存' + title + '計時長度');
    } catch (error) {
      if (section.isConnected) notify(error.message);
    } finally {
      saving = false;
      if (section.isConnected) render();
    }
  }

  return { section, render, sync };
}

function floatingTimerPanel(id, title, content) {
  const popup = element('section', { id, className: 'judge-timer-panel', hidden: true, ariaLabel: title }, content);
  const toggle = button(title, () => setOpen(popup.hidden), 'primary judge-timer-button');
  toggle.setAttribute('aria-controls', id);
  toggle.setAttribute('aria-expanded', 'false');
  const section = element('div', { className: 'judge-timer-floating', hidden: true }, toggle, popup);

  function setOpen(open) {
    popup.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }

  section.onkeydown = event => {
    if (event.key !== 'Escape' || popup.hidden) return;
    setOpen(false);
    toggle.focus();
  };

  function setLabel(text, finished = false) {
    toggle.classList.toggle('is-finished', finished);
    section.hidden = !text;
    if (!text && !popup.hidden) setOpen(false);
    if (text && toggle.textContent !== text) toggle.textContent = text;
  }

  return { section, setLabel };
}

let openingCalled = false;

async function openCalledApplicant(current) {
  if (openingCalled || !mayLeave()) return;
  openingCalled = true;
  try {
    const latest = await api('roster', judgeToken);
    const person = latest.applicants.find(person => person.queueNumber === current && !person.cancelled);
    if (!person) throw new Error('目前叫號已更新，請確認號碼。');
    dirty = false;
    showReview(latest.judge, person, latest.applicants.find(person => person.id === latest.judge.goldenApplicant));
  } catch (error) {
    notify(error.message);
  } finally {
    openingCalled = false;
  }
}

function judgeQueueStatus(updateSupplements, activeQueueNumber = null, onCurrentChange) {
  const eventId = config.event.id;
  const token = judgeToken;
  const values = {};
  const stages = Object.entries(timerStages).map(([stage, title]) => {
    const value = element('dd', { className: 'judge-queue-value', textContent: '—' });
    values[stage] = value;
    return element('div', { className: 'judge-queue-stage' }, element('dt', {}, title), value);
  });
  const notice = element('p', { className: 'judge-queue-notice' }, '載入中…');
  const timer = judgeTimer(judgeStage, timerStages[judgeStage]);
  let timerFinished = null;
  let supplementsVersion = '';
  const AudioContextType = window.AudioContext || window.webkitAudioContext;
  const sound = AudioContextType ? button('計時提示音', async () => {
    if (!judgeAlertEnabled) {
      try {
        judgeAlertAudio ??= new AudioContextType();
        await judgeAlertAudio.resume();
      } catch {
        notify('此裝置目前無法啟用提示音。');
        return;
      }
    }
    judgeAlertEnabled = !judgeAlertEnabled;
    sound.setAttribute('aria-pressed', String(judgeAlertEnabled));
  }, 'compact-button') : null;
  if (sound) {
    sound.setAttribute('aria-pressed', String(judgeAlertEnabled));
    timer.section.append(sound);
  }
  const floatingTimer = floatingTimerPanel('judge-timer-panel', timerStages[judgeStage] + '計時器', timer.section);
  const strip = element('section', { className: 'judge-queue' },
    element('div', { className: 'judge-queue-head' }, element('h2', {}, '目前叫號'), notice),
    element('div', { className: 'judge-queue-content', ariaLive: 'polite' },
      element('dl', { className: 'judge-queue-stages' }, stages)),
    floatingTimer.section);

  function renderTimer() {
    const { label, finished } = timer.render();
    if (finished && timerFinished === false && judgeAlertEnabled && judgeAlertAudio?.state === 'running') {
      const tone = judgeAlertAudio.createOscillator();
      const volume = judgeAlertAudio.createGain();
      tone.frequency.value = 660;
      volume.gain.value = 0.12;
      tone.connect(volume).connect(judgeAlertAudio.destination);
      tone.start();
      tone.stop(judgeAlertAudio.currentTime + 0.35);
    }
    if (label) timerFinished = finished;
    floatingTimer.setLabel(finished ? label + ' · 時間到' : label, finished);
  }

  function renderStage(stage, current, available) {
    const value = values[stage];
    const called = current != null;
    const text = called ? number(current) + ' 號' : available ? '尚未叫號' : '—';
    const open = called && stage === judgeStage && current !== activeQueueNumber;
    const stateKey = text + '|' + open;
    if (value.dataset.state !== stateKey) {
      value.dataset.state = stateKey;
      value.replaceChildren(open ? button(text, () => openCalledApplicant(current), 'compact-button') : text);
    }
    value.classList.toggle('is-called', called);
  }
  async function refresh() {
    if (!strip.isConnected) return;
    let message = '';
    let queue;
    const sentAt = performance.now();
    try {
      queue = await api('judge-live', token, undefined, eventId, { 'X-Choir-Supplements': supplementsVersion });
    } catch (error) {
      message = error.status === 409 ? '場次已切換，請更新名單。' : '暫時無法取得目前叫號。';
    }
    if (!strip.isConnected) return;
    timer.sync(queue?.timers?.[judgeStage], sentAt);
    renderTimer();
    renderStage('interview', queue?.interview.current, Boolean(queue));
    renderStage('audition', queue?.audition.current, Boolean(queue));
    onCurrentChange?.(queue?.[judgeStage]?.current ?? null);
    if (queue?.supplements) {
      updateSupplements(queue.supplements);
      supplementsVersion = queue.supplementsVersion;
    }
    if (notice.textContent !== message) notice.textContent = message;
    setTimeout(refresh, 5000);
  }
  const ticker = setInterval(() => {
    if (strip.isConnected) renderTimer();
    else clearInterval(ticker);
  }, 250);
  queueMicrotask(refresh);
  return strip;
}

function personalReport(judge, applicants) {
  const interview = judge.stage === 'interview';
  const fields = interview ? ['面談內容'] : [...config.items, '合計', 'Golden', ...config.notes];
  const headers = ['場次', '報名編號', '稱呼', '考官編號', '考官姓名', ...fields, '更新時間（UTC）'];
  const rows = [];
  for (const { id, name, review } of applicants) {
    const golden = !interview && judge.goldenApplicant === id;
    if (!review && !golden) continue;
    const row = [config.event.name, number(id), name, number(judge.id), judge.name];
    if (interview) {
      row.push(review.note);
    } else {
      const total = review ? review.scores.reduce((sum, score) => sum + score, 0) : '';
      row.push(...config.items.map((_, i) => review?.scores[i] ?? ''), total, golden ? '是' : '',
        ...config.notes.map((_, i) => review?.notes[i] ?? ''));
    }
    rows.push([...row, review?.updated ?? '']);
  }
  return { headers, rows };
}

function showRoster({ judge, applicants }) {
  staffLogout.textContent = '登出並釋放裝置';
  const interview = judge.stage === 'interview';
  const pending = interview ? '待記錄' : '待評分';
  const done = interview ? '已記錄' : '已評分';
  const completed = applicants.filter(person => person.review).length;
  const pendingCount = applicants.filter(person => !person.review && !person.cancelled).length;
  const goldenPerson = applicants.find(person => person.id === judge.goldenApplicant);
  const ordered = [...applicants].sort((a, b) =>
    (a.queueNumber ?? Infinity) - (b.queueNumber ?? Infinity) || a.id - b.id);
  const search = element('input', { type: 'search', placeholder: '搜尋號碼或稱呼…', ariaLabel: '搜尋編號或稱呼' });
  let activeFilter = 'all';
  const filterOptions = [
    ['all', '全部 ' + applicants.length],
    ['pending', pending + ' ' + pendingCount],
    ['done', done + ' ' + completed],
  ];
  const filterButtons = filterOptions.map(([value, title]) => {
    const pill = button(title, () => {
      activeFilter = value;
      for (const { key, node } of filterButtons) node.setAttribute('aria-pressed', String(key === activeFilter));
      update();
    }, 'filter-pill');
    pill.setAttribute('aria-pressed', String(value === activeFilter));
    return { key: value, node: pill };
  });
  const filterBar = element('div', { className: 'filter-pills', role: 'group',
    ariaLabel: interview ? '面談紀錄狀態' : '評分狀態' }, filterButtons.map(({ node }) => node));
  const list = element('div', { className: 'roster' });
  const supplementBadges = new Map();
  const rowsByNumber = new Map();
  let currentNumber = null;
  function highlightCurrent(nextNumber) {
    const previous = rowsByNumber.get(currentNumber);
    if (currentNumber !== nextNumber) previous?.removeAttribute('aria-current');
    currentNumber = nextNumber;
    rowsByNumber.get(currentNumber)?.setAttribute('aria-current', 'true');
  }
  function updateSupplements(supplements) {
    for (const person of applicants) {
      person.supplement = supplements[person.id] ?? '';
      const badge = supplementBadges.get(person.id);
      if (badge) badge.hidden = !person.supplement;
    }
  }
  function update() {
    supplementBadges.clear();
    rowsByNumber.clear();
    const query = search.value.trim().toLowerCase();
    const matches = ordered.filter(person =>
      ((person.queueNumber != null && number(person.queueNumber).includes(query)) || person.name.toLowerCase().includes(query)) &&
      (activeFilter === 'all' || (activeFilter === 'done' ? Boolean(person.review) : !person.review && !person.cancelled)));
    list.replaceChildren(...matches.map(person => {
      const stateClass = person.cancelled ? 'is-cancelled' : judge.goldenApplicant === person.id ? 'is-golden' :
        person.review ? 'is-done' : 'is-pending';
      const classes = ['person', stateClass, person.queueNumber == null && 'is-unregistered'].filter(Boolean).join(' ');
      const item = button('', () => showReview(judge, person, goldenPerson), classes);
      const badge = element('span', { className: 'supplement-badge', hidden: !person.supplement }, '有現場補充 · 第五部分');
      supplementBadges.set(person.id, badge);
      if (person.queueNumber != null && !person.cancelled) rowsByNumber.set(person.queueNumber, item);
      item.append(
        element('span', { className: 'person-number' }, queueLabel(person)),
        element('span', { className: 'person-body' },
          element('span', { className: 'current-call' }, interview ? '目前面試' : '目前試唱'),
          element('span', { className: 'person-name' }, person.name), badge),
        element('span', { className: 'status' }, person.cancelled ? '已取消面試' : judge.goldenApplicant === person.id ? '★ Golden' :
          person.review ? done : pending));
      return item;
    }));
    highlightCurrent(currentNumber);
    if (!matches.length) list.append(element('p', { className: 'muted' }, applicants.length ? '沒有符合條件的應試者。' : '等待管理端匯入問卷資料。'));
  }
  search.oninput = update;
  update();
  const progress = element('progress', {
    className: 'roster-progress',
    value: completed,
    max: Math.max(1, applicants.length),
    ariaLabel: done + '進度',
  });
  const headerBar = element('div', { className: 'page-heading roster-heading' },
    config.demo ? element('span', { className: 'demo-pill', textContent: '展示模式 · 虛構資料' }) : null,
    element('div', { className: 'heading-row' },
      element('h1', { textContent: '應試名單' }),
      button('更新名單', () => show(), 'compact-button ghost')),
    element('p', { className: 'page-subtitle',
      textContent: [config.event?.name, judgeLabel(judge), done + ' ' + completed + '/' + applicants.length].filter(Boolean).join(' · ') }),
    progress);
  const title = interview ? '面談紀錄' : '試唱紀錄';
  const { headers, rows } = personalReport(judge, applicants);
  const exports = reportButtons('我的' + title, headers, () => rows, title + '-' + judgeLabel(judge));
  exports.forEach(control => { control.disabled = !rows.length; });
  headerBar.append(element('div', { className: 'row' }, exports));
  if (!interview) headerBar.append(element('small', { className: 'muted' }, '下載檔案包含您的私人備註，請妥善保管。'));
  app.replaceChildren(
    headerBar,
    judgeQueueStatus(updateSupplements, null, highlightCurrent),
    element('div', { className: 'roster-controls' }, search, filterBar),
    list);
}

const STAFF_LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const STAFF_CLEFS = {
  bass: {
    label: '低音譜',
    ariaLabel: '低音譜記號',
    bottomLine: 18, // G2
    topLine: 26,    // A3
    middleLine: 22, // D3
    minStep: 12,    // A1
    maxStep: 32,    // G4
  },
  treble: {
    label: '高音譜',
    ariaLabel: '高音譜記號',
    bottomLine: 30, // E4
    topLine: 38,    // F5
    middleLine: 34, // B4
    minStep: 24,    // F3
    maxStep: 44,    // E6
  },
};
const STAFF_MIN_STEP = STAFF_CLEFS.bass.minStep;
const STAFF_MAX_STEP = STAFF_CLEFS.treble.maxStep;
const STAFF_VIEWBOX = { width: 240, height: 164, centerY: 82, stepDy: 6.5, noteX: 142 };

function svgElement(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child != null) node.append(child);
  }
  return node;
}

function stepToNote(step) {
  const octave = Math.floor(step / 7);
  const letter = STAFF_LETTERS[((step % 7) + 7) % 7];
  return { letter, octave };
}

function formatStaffPitch(step, accidental = '', pretty = false) {
  if (step == null) return '';
  const { letter, octave } = stepToNote(step);
  const mark = pretty
    ? (accidental === '#' ? '♯' : accidental === 'b' ? '♭' : '')
    : (accidental === '#' || accidental === 'b' ? accidental : '');
  return letter + mark + octave;
}

function parseStaffPitch(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const match = text.match(/^([A-Ga-g])([#♯b♭]?)(-?\d)$/);
  if (!match) return null;
  const letter = match[1].toUpperCase();
  const accidental = match[2] === '#' || match[2] === '♯' ? '#' : match[2] === 'b' || match[2] === '♭' ? 'b' : '';
  const octave = Number(match[3]);
  const step = octave * 7 + STAFF_LETTERS.indexOf(letter);
  if (step < STAFF_MIN_STEP || step > STAFF_MAX_STEP) return null;
  return { step, accidental };
}

const voiceKey = voice => voice.replace(/\s+/g, '').toLowerCase();

function pitchField(title, saved, defaultClef = 'bass') {
  const state = {
    clef: defaultClef,
    step: null,
    accidental: '',
    customMode: false,
    hoverStep: null,
  };

  function applySaved(raw) {
    const trimmed = String(raw ?? '').trim();
    const parsed = parseStaffPitch(trimmed);
    state.hoverStep = null;
    if (parsed) {
      state.step = parsed.step;
      state.accidental = parsed.accidental;
      state.customMode = false;
      const preferred = STAFF_CLEFS[defaultClef];
      if (parsed.step < preferred.minStep || parsed.step > preferred.maxStep) {
        state.clef = defaultClef === 'bass' ? 'treble' : 'bass';
      } else {
        state.clef = defaultClef;
      }
    } else if (trimmed) {
      state.step = null;
      state.accidental = '';
      state.customMode = true;
      state.clef = defaultClef;
    } else {
      state.step = null;
      state.accidental = '';
      state.customMode = false;
      state.clef = defaultClef;
    }
  }

  const badge = element('span', { className: 'pitch-badge' });
  const clefButtons = ['bass', 'treble'].map(clefKey => {
    const btn = button(STAFF_CLEFS[clefKey].label, () => {
      if (state.clef === clefKey) return;
      state.clef = clefKey;
      state.hoverStep = null;
      render();
    }, 'pitch-seg-btn');
    btn.setAttribute('aria-label', title + '切換為' + STAFF_CLEFS[clefKey].ariaLabel);
    btn.dataset.clef = clefKey;
    return btn;
  });
  const clefToggle = element('div', { className: 'pitch-segmented', role: 'group', ariaLabel: title + '譜號切換' }, clefButtons);

  const svg = svgElement('svg', {
    class: 'staff-svg',
    viewBox: `0 0 ${STAFF_VIEWBOX.width} ${STAFF_VIEWBOX.height}`,
    role: 'slider',
    tabindex: '0',
    'aria-label': title + '五線譜選音',
  });
  const staffLinesLayer = svgElement('g', { class: 'staff-lines' });
  const clefLayer = svgElement('g', { class: 'staff-clef', 'aria-hidden': 'true' });
  const hoverLayer = svgElement('g', { class: 'staff-hover', 'aria-hidden': 'true' });
  const noteLayer = svgElement('g', { class: 'staff-note', 'aria-hidden': 'true' });
  const hintText = svgElement('text', {
    class: 'staff-hint', x: 144, y: STAFF_VIEWBOX.centerY + 4, 'text-anchor': 'middle',
  });
  for (let i = -2; i <= 2; i += 1) {
    const y = STAFF_VIEWBOX.centerY + i * (STAFF_VIEWBOX.stepDy * 2);
    staffLinesLayer.append(svgElement('line', { x1: 12, y1: y, x2: 228, y2: y }));
  }
  svg.append(staffLinesLayer, clefLayer, hoverLayer, noteLayer, hintText);

  const stepDownBtn = button('▼', () => nudgeStep(-1), 'pitch-step-btn');
  stepDownBtn.setAttribute('aria-label', title + '降一音位');
  const stepUpBtn = button('▲', () => nudgeStep(1), 'pitch-step-btn');
  stepUpBtn.setAttribute('aria-label', title + '升一音位');
  const stepGroup = element('div', { className: 'pitch-segmented' }, stepDownBtn, stepUpBtn);

  const accidentalButtons = [
    ['b', '♭', '降記號'],
    ['', '♮', '還原記號'],
    ['#', '♯', '升記號'],
  ].map(([acc, symbol, accLabel]) => {
    const btn = button(symbol, () => {
      if (state.step == null || state.customMode) return;
      if (state.accidental === acc) return;
      state.accidental = acc;
      render();
      emitChange();
    }, 'pitch-seg-btn pitch-acc-btn');
    btn.setAttribute('aria-label', title + accLabel);
    btn.dataset.acc = acc;
    return btn;
  });
  const accidentalGroup = element('div', { className: 'pitch-segmented', role: 'group', ariaLabel: title + '升降記號' }, accidentalButtons);

  const clearBtn = button('清除', () => {
    if (state.step == null && !state.customMode && !custom.value) return;
    state.step = null;
    state.accidental = '';
    state.customMode = false;
    custom.value = '';
    updateCustomValidity();
    render();
    emitChange();
  }, 'pitch-action-btn');

  const customToggleBtn = button('自訂', () => {
    state.customMode = !state.customMode;
    if (state.customMode && !custom.value && state.step != null) {
      custom.value = formatStaffPitch(state.step, state.accidental);
    }
    updateCustomValidity();
    render();
    emitChange();
    if (state.customMode) custom.focus();
  }, 'pitch-action-btn');

  const custom = element('input', { maxLength: 1000, placeholder: '例如 B1、D♭3 或補充說明' });
  const customLabel = label('自訂' + title, custom);
  customLabel.className = 'pitch-custom-label';

  const staffWrap = element('div', { className: 'staff-wrap' }, svg);
  const controlsRow = element('div', { className: 'pitch-controls' },
    stepGroup, accidentalGroup,
    element('div', { className: 'pitch-actions' }, clearBtn, customToggleBtn));
  const control = element('div', { className: 'pitch-field' },
    element('div', { className: 'pitch-header' },
      element('div', { className: 'pitch-title-group' },
        element('span', { className: 'pitch-title' }, title),
        badge),
      clefToggle),
    staffWrap,
    controlsRow,
    customLabel);

  function emitChange() {
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function updateCustomValidity() {
    customLabel.hidden = !state.customMode;
    custom.disabled = !state.customMode;
    custom.required = state.customMode;
    custom.setCustomValidity(custom.required && custom.value && !custom.value.trim() ? '請填入音高。' : '');
  }

  custom.oninput = () => {
    updateCustomValidity();
    renderBadge();
  };

  function stepToY(step, clef) {
    return STAFF_VIEWBOX.centerY - (step - clef.middleLine) * STAFF_VIEWBOX.stepDy;
  }

  function clientYToStep(clientY) {
    const rect = svg.getBoundingClientRect();
    if (!rect.height) return STAFF_CLEFS[state.clef].middleLine;
    const svgY = ((clientY - rect.top) / rect.height) * STAFF_VIEWBOX.height;
    const clef = STAFF_CLEFS[state.clef];
    const rawStep = Math.round(clef.middleLine + (STAFF_VIEWBOX.centerY - svgY) / STAFF_VIEWBOX.stepDy);
    return Math.min(clef.maxStep, Math.max(clef.minStep, rawStep));
  }

  function selectStep(nextStep) {
    if (state.customMode) {
      state.customMode = false;
      updateCustomValidity();
    }
    if (state.step === nextStep) {
      render();
      return;
    }
    state.step = nextStep;
    render();
    emitChange();
  }

  function nudgeStep(delta) {
    const clef = STAFF_CLEFS[state.clef];
    if (state.customMode) {
      state.customMode = false;
      updateCustomValidity();
    }
    if (state.step == null || state.step < clef.minStep || state.step > clef.maxStep) {
      state.step = clef.middleLine;
      state.accidental = '';
    } else {
      const next = Math.min(clef.maxStep, Math.max(clef.minStep, state.step + delta));
      if (next === state.step) return;
      state.step = next;
    }
    render();
    emitChange();
  }

  let dragging = false;
  svg.addEventListener('pointerdown', event => {
    if (event.button != null && event.button !== 0) return;
    dragging = true;
    try { svg.setPointerCapture(event.pointerId); } catch {}
    selectStep(clientYToStep(event.clientY));
  });
  svg.addEventListener('pointermove', event => {
    const hovered = clientYToStep(event.clientY);
    if (dragging) {
      selectStep(hovered);
    } else if (event.pointerType === 'mouse' && state.hoverStep !== hovered) {
      state.hoverStep = hovered;
      renderHover();
    }
  });
  const endDrag = () => { dragging = false; };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('pointerleave', () => {
    dragging = false;
    if (state.hoverStep != null) {
      state.hoverStep = null;
      renderHover();
    }
  });
  svg.addEventListener('keydown', event => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      event.preventDefault();
      nudgeStep(1);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      event.preventDefault();
      nudgeStep(-1);
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      clearBtn.click();
    }
  });

  function renderClef() {
    clefLayer.replaceChildren();
    if (state.clef === 'bass') {
      clefLayer.append(
        svgElement('circle', { cx: 31.5, cy: 69, r: 4.1, fill: 'currentColor' }),
        svgElement('path', {
          d: 'M 31.5 69 C 28.5 60, 36 55.5, 43 56.5 C 52 58, 54.5 68, 51.5 79 C 48.5 90, 38.5 98.5, 25.5 104',
          fill: 'none', stroke: 'currentColor', 'stroke-width': 4, 'stroke-linecap': 'round',
        }),
        svgElement('circle', { cx: 60.5, cy: 62.5, r: 2.5, fill: 'currentColor' }),
        svgElement('circle', { cx: 60.5, cy: 75.5, r: 2.5, fill: 'currentColor' }),
      );
    } else {
      clefLayer.append(
        svgElement('path', {
          d: 'M 42 99 C 36 96, 36 86, 43 85 C 51 84, 54 94, 50 101 C 46 108, 34 109, 29 101 C 24 92, 29 80, 39 70 C 48 61, 50 47, 46 37 C 44 33, 39 35, 39 43 C 39 58, 42 88, 43 114 C 43.5 121, 37 124, 32.5 120',
          fill: 'none', stroke: 'currentColor', 'stroke-width': 3.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
        svgElement('circle', { cx: 32.5, cy: 119, r: 3.1, fill: 'currentColor' }),
      );
    }
  }

  function renderLedgerLines(layer, step, clef) {
    if (step <= clef.bottomLine - 2) {
      for (let s = clef.bottomLine - 2; s >= step; s -= 2) {
        const ly = stepToY(s, clef);
        layer.append(svgElement('line', {
          class: 'staff-ledger', x1: STAFF_VIEWBOX.noteX - 15, y1: ly, x2: STAFF_VIEWBOX.noteX + 15, y2: ly,
        }));
      }
    } else if (step >= clef.topLine + 2) {
      for (let s = clef.topLine + 2; s <= step; s += 2) {
        const ly = stepToY(s, clef);
        layer.append(svgElement('line', {
          class: 'staff-ledger', x1: STAFF_VIEWBOX.noteX - 15, y1: ly, x2: STAFF_VIEWBOX.noteX + 15, y2: ly,
        }));
      }
    }
  }

  function renderAccidental(layer, y, accidental) {
    const ax = STAFF_VIEWBOX.noteX - 21;
    if (accidental === '#') {
      layer.append(
        svgElement('path', {
          class: 'staff-accidental',
          d: `M ${ax - 2.6} ${y - 9} L ${ax - 2.6} ${y + 9} M ${ax + 2.6} ${y - 9} L ${ax + 2.6} ${y + 9}`,
          fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round',
        }),
        svgElement('path', {
          class: 'staff-accidental',
          d: `M ${ax - 6} ${y - 2} L ${ax + 6} ${y - 4.6} M ${ax - 6} ${y + 4.6} L ${ax + 6} ${y + 2}`,
          fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round',
        }),
      );
    } else if (accidental === 'b') {
      layer.append(
        svgElement('path', {
          class: 'staff-accidental',
          d: `M ${ax - 2.5} ${y - 13} L ${ax - 2.5} ${y + 5.2} C ${ax + 4.8} ${y + 2.2}, ${ax + 5} ${y - 4.2}, ${ax - 2.5} ${y - 1}`,
          fill: 'none', stroke: 'currentColor', 'stroke-width': 1.85, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
      );
    }
  }

  function renderHover() {
    hoverLayer.replaceChildren();
    if (state.hoverStep == null || state.customMode) return;
    const clef = STAFF_CLEFS[state.clef];
    const y = stepToY(state.hoverStep, clef);
    renderLedgerLines(hoverLayer, state.hoverStep, clef);
    hoverLayer.append(
      svgElement('ellipse', {
        class: 'staff-notehead-ghost',
        cx: STAFF_VIEWBOX.noteX, cy: y, rx: 7.4, ry: 5.3,
        transform: `rotate(-18 ${STAFF_VIEWBOX.noteX} ${y})`,
      }),
      svgElement('text', {
        class: 'staff-hover-label',
        x: STAFF_VIEWBOX.noteX + 20, y: y + 4,
      }, formatStaffPitch(state.hoverStep, state.accidental, true)),
    );
  }

  function renderBadge() {
    if (state.customMode) {
      const text = custom.value.trim();
      badge.textContent = text ? '自訂：' + text : '自訂未填寫';
      badge.classList.toggle('is-filled', Boolean(text));
    } else if (state.step != null) {
      badge.textContent = formatStaffPitch(state.step, state.accidental, true);
      badge.classList.add('is-filled');
    } else {
      badge.textContent = '未填寫';
      badge.classList.remove('is-filled');
    }
  }

  function render() {
    const clef = STAFF_CLEFS[state.clef];
    renderClef();
    noteLayer.replaceChildren();
    hintText.textContent = '';

    const inRange = state.step != null && state.step >= clef.minStep && state.step <= clef.maxStep;
    if (!state.customMode && inRange) {
      const y = stepToY(state.step, clef);
      renderLedgerLines(noteLayer, state.step, clef);
      if (state.accidental) renderAccidental(noteLayer, y, state.accidental);
      const stemUp = state.step < clef.middleLine;
      const stemX = stemUp ? STAFF_VIEWBOX.noteX + 6.8 : STAFF_VIEWBOX.noteX - 6.8;
      const stemY2 = stemUp ? y - 34 : y + 34;
      noteLayer.append(
        svgElement('line', {
          class: 'staff-stem', x1: stemX, y1: y, x2: stemX, y2: stemY2,
        }),
        svgElement('ellipse', {
          class: 'staff-notehead',
          cx: STAFF_VIEWBOX.noteX, cy: y, rx: 7.6, ry: 5.4,
          transform: `rotate(-18 ${STAFF_VIEWBOX.noteX} ${y})`,
        }),
        svgElement('text', {
          class: 'staff-note-label',
          x: STAFF_VIEWBOX.noteX + 20, y: y + 4,
        }, formatStaffPitch(state.step, state.accidental, true)),
      );
    } else if (!state.customMode && state.step != null) {
      const pretty = formatStaffPitch(state.step, state.accidental, true);
      hintText.textContent = `${pretty} 超出${clef.label}範圍，請點選音位或切換譜號`;
    } else if (!state.customMode) {
      hintText.textContent = '點擊或拖曳五線譜選音';
    }

    renderHover();
    renderBadge();

    staffWrap.hidden = state.customMode;
    clefToggle.hidden = state.customMode;
    stepGroup.hidden = state.customMode;
    accidentalGroup.hidden = state.customMode;

    for (const btn of clefButtons) {
      const active = btn.dataset.clef === state.clef;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    for (const btn of accidentalButtons) {
      const active = state.step != null && !state.customMode && btn.dataset.acc === state.accidental;
      btn.classList.toggle('is-active', active);
      btn.disabled = state.step == null || state.customMode;
      btn.setAttribute('aria-pressed', String(active));
    }
    stepDownBtn.disabled = state.customMode || (inRange && state.step <= clef.minStep);
    stepUpBtn.disabled = state.customMode || (inRange && state.step >= clef.maxStep);
    clearBtn.disabled = state.step == null && !state.customMode && !custom.value;
    customToggleBtn.classList.toggle('is-active', state.customMode);
    customToggleBtn.textContent = state.customMode ? '返回五線譜' : '自訂';
    svg.setAttribute('aria-valuemin', String(clef.minStep));
    svg.setAttribute('aria-valuemax', String(clef.maxStep));
    svg.setAttribute('aria-valuenow', inRange ? String(state.step) : '');
    svg.setAttribute('aria-valuetext', state.step != null
      ? `${clef.ariaLabel} ${formatStaffPitch(state.step, state.accidental, true)}`
      : `${clef.ariaLabel} 未填寫`);
  }

  applySaved(saved);
  if (state.customMode) custom.value = saved;
  updateCustomValidity();
  render();

  return {
    control,
    value: () => state.customMode ? custom.value.trim() : formatStaffPitch(state.step, state.accidental),
    draftValue: () => state.customMode ? ['custom', custom.value] : [formatStaffPitch(state.step, state.accidental), ''],
    restoreDraft: ([choice, text]) => {
      if (choice === 'custom') {
        state.customMode = true;
        state.step = null;
        state.accidental = '';
        custom.value = text;
      } else {
        applySaved(choice);
        custom.value = text;
      }
      updateCustomValidity();
      render();
    },
  };
}

function reviewDraft(judge, person, read, restore) {
  const key = 'choir-draft:' + JSON.stringify([config.event.id, judge.stage, judge.id, person.id]);
  const base = JSON.stringify([judge.name, person.name, person.review ?? null]);
  const initialValues = JSON.stringify(read());
  const status = element('small', { className: 'muted', role: 'status' });
  const discard = button('捨棄草稿', () => {
    if (!confirm('要捨棄這份尚未儲存的草稿嗎？')) return;
    restore(JSON.parse(initialValues));
    clear();
    dirty = false;
    notify('已捨棄草稿');
  }, 'compact-button ghost');
  const controls = element('div', { className: 'row review-draft-controls', hidden: true }, status, discard);

  function clear() {
    try { localStorage.removeItem(key); } catch {}
    status.textContent = '';
    controls.hidden = true;
  }
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.base === base && Date.now() - saved.time < 24 * 60 * 60 * 1000 && Array.isArray(saved.values)) {
      if (restore(saved.values) !== false && JSON.stringify(read()) !== initialValues) {
        dirty = true;
        status.textContent = '已還原此裝置上的草稿。';
        controls.hidden = false;
      } else {
        clear();
      }
    } else if (saved) clear();
  } catch { clear(); }

  function save() {
    const values = read();
    if (JSON.stringify(values) === initialValues) {
      clear();
      dirty = false;
      return;
    }
    dirty = true;
    controls.hidden = false;
    try {
      localStorage.setItem(key, JSON.stringify({ base, time: Date.now(), values }));
      if (!status.textContent) status.textContent = '草稿已暫存在此裝置。';
    } catch {
      status.textContent = '無法暫存草稿，請在離開前儲存。';
    }
  }
  return { controls, save, clear };
}

function showReview(judge, person, goldenPerson) {
  window.scrollTo(0, 0);
  if (judge.stage === 'interview') {
    const note = element('textarea', { required: true, maxLength: 1000, placeholder: '記錄面談重點、印象或建議…', value: person.review?.note ?? '' });
    const draft = reviewDraft(judge, person, () => [note.value], values => {
      if (values.length !== 1 || typeof values[0] !== 'string') return false;
      note.value = values[0];
      return true;
    });
    const form = formWith(async () => {
      note.readOnly = true;
      try {
        await api('interview-note', judgeToken, { applicant: person.id, note: note.value.trim() });
      } finally {
        note.readOnly = false;
      }
      draft.clear();
      dirty = false;
      notify('面談紀錄已儲存');
      await show();
    }, label('面談內容（僅自己可見）', note),
    element('small', { className: 'muted' }, '只有你能查看及下載面談紀錄。解鎖結果後也不會公開。'),
    draft.controls, element('div', { className: 'row review-actions' }, submit(person.review ? '更新面談紀錄' : '儲存面談紀錄')));
    form.oninput = draft.save;
    showJudgeForm(judge, person, panel(element('h2', {}, '面談紀錄'), form));
    return;
  }
  const savedNotes = person.review?.notes ?? [];
  const pitches = config.notes.slice(0, 2).map((title, i) => pitchField(title, savedNotes[i] ?? '', i === 0 ? 'bass' : 'treble'));
  const [firstVoice, secondVoice] = [2, 3].map(index => {
    const saved = savedNotes[index] ?? '';
    const known = config.voices.find(voice => voiceKey(voice) === voiceKey(saved));
    const legacy = saved && !known ? option(saved, '原紀錄：' + saved) : null;
    const field = element('select', {}, option('', '未選擇'), config.voices.map(value => option(value, value)), legacy);
    field.value = known ?? saved;
    return field;
  });
  function updateVoiceChoices() {
    if (!firstVoice.value || firstVoice.value === secondVoice.value) secondVoice.value = '';
    secondVoice.disabled = !firstVoice.value;
    for (const choice of secondVoice.options) {
      choice.disabled = Boolean(choice.value && choice.value === firstVoice.value);
    }
  }
  firstVoice.onchange = updateVoiceChoices;
  updateVoiceChoices();
  const comments = config.notes.slice(4).map((_, i) => element('textarea', {
    value: savedNotes[i + 4] ?? '', maxLength: 1000, placeholder: '填寫' + config.notes[i + 4] + '…',
  }));
  const scores = [];
  const scoreTiles = config.items.map((itemTitle, index) => {
    const select = element('select', { required: true, ariaLabel: itemTitle + '分數' }, option('', '請選'),
      Array.from({ length: config.max }, (_, i) => option(i + 1, String(i + 1))));
    select.value = String(person.review?.scores[index] ?? '');
    scores.push(select);
    const minus = button('−', () => stepScore(-1), 'score-step-btn');
    const plus = button('+', () => stepScore(1), 'score-step-btn');
    minus.setAttribute('aria-label', '減少' + itemTitle + '分數');
    plus.setAttribute('aria-label', '增加' + itemTitle + '分數');
    const tile = element('div', { className: 'score-tile' },
      element('span', { className: 'score-tile-label' }, itemTitle),
      element('div', { className: 'score-stepper' }, minus, select, plus));
    function syncTile() {
      const value = Number(select.value);
      const valid = select.validity.valid && value >= 1;
      tile.classList.toggle('is-filled', valid);
      minus.disabled = valid && value <= 1;
      plus.disabled = valid && value >= config.max;
    }
    function stepScore(delta) {
      const current = Number(select.value);
      const next = select.value === ''
        ? (delta > 0 ? Math.ceil(config.max / 2) : 1)
        : Math.min(config.max, Math.max(1, current + delta));
      select.value = String(next);
      syncTile();
      draft.save();
      updateTotal();
    }
    select.addEventListener('change', syncTile);
    syncTile();
    return tile;
  });
  const total = element('output', { className: 'summary' });
  function updateTotal() {
    const ready = scores.every(field => field.validity.valid);
    total.classList.toggle('is-ready', ready);
    total.textContent = ready ? '合計 ' + scores.reduce((sum, select) => sum + Number(select.value), 0) +
      ' / ' + config.max * scores.length : '填完各項後顯示合計';
  }
  const goldenWarning = element('p', { id: 'golden-warning' });
  const golden = button('★ 送出 Golden', async () => {
    if (!confirm('確定將本場唯一一票 Golden 給「' + person.name + '」？送出後無法撤回或修改。')) return;
    golden.disabled = true;
    try {
      const { goldenApplicant } = await api('golden', judgeToken, { applicant: person.id });
      judge.goldenApplicant = goldenApplicant;
      renderGolden();
      notify('Golden 已送出給「' + person.name + '」');
    } catch (error) {
      golden.disabled = false;
      notify(error.message);
    }
  }, 'golden-button');
  golden.setAttribute('aria-describedby', goldenWarning.id);
  function renderGolden() {
    const sent = judge.goldenApplicant != null;
    golden.disabled = sent;
    golden.textContent = sent ? '★ Golden 已送出' : '★ 送出 Golden';
    goldenWarning.textContent = sent
      ? '已將本場 Golden 送給「' + (judge.goldenApplicant === person.id ? person.name :
        goldenPerson?.name ?? '另一位應試者') + '」，無法撤回或修改。'
      : '每場每位考官只有一票，送出後無法撤回或修改。';
  }
  renderGolden();
  const goldenPanel = element('section', { className: 'golden-panel', ariaLabel: 'Golden' },
    goldenWarning, golden);
  const fields = [...scores, firstVoice, secondVoice, ...comments];
  const readDraft = () => [...pitches.map(pitch => pitch.draftValue()), ...fields.map(field => field.value)];
  const draft = reviewDraft(judge, person, readDraft, values => {
    if (values.length !== pitches.length + fields.length) return false;
    if (pitches.some((_, index) => !Array.isArray(values[index]) || values[index].length !== 2)) return false;
    pitches.forEach((pitch, index) => pitch.restoreDraft(values[index]));
    fields.forEach((field, index) => { field.value = values[pitches.length + index]; });
    updateVoiceChoices();
    scores.forEach(field => field.dispatchEvent(new Event('change')));
    updateTotal();
    return true;
  });
  const save = submit(person.review ? '更新評分' : '儲存評分');
  const form = formWith(async () => {
    form.inert = true;
    try {
      await api('review', judgeToken, {
        applicant: person.id, scores: scores.map(select => Number(select.value)),
        notes: [...pitches.map(pitch => pitch.value()), firstVoice.value, secondVoice.value, ...comments.map(input => input.value.trim())],
      });
    } finally {
      form.inert = false;
    }
    draft.clear();
    dirty = false;
    notify('評分已儲存');
    await show();
  }, fieldGroup('分數（每項 1–' + config.max + ' 分）',
    element('div', { className: 'scores' }, scoreTiles), total),
  fieldGroup('音域與聲部',
    element('div', { className: 'pitch-range' }, pitches.map(pitch => pitch.control)),
    element('div', { className: 'range' }, label(config.notes[2], firstVoice), label(config.notes[3], secondVoice))),
  comments.length ? fieldGroup('評語', ...comments.map((field, i) => label(config.notes[i + 4] +
    (i === 0 ? '（解鎖後工作人員可見）' : '（僅自己可見，不列入共用報表）'), field))) : null,
  draft.controls, element('div', { className: 'row review-actions' }, save));
  form.oninput = () => { draft.save(); updateTotal(); };
  form.onchange = () => { draft.save(); updateTotal(); };
  updateTotal();

  showJudgeForm(judge, person, panel(element('h2', {}, '考官評分'), form), goldenPanel);
}

function readOnlySupplement(content) {
  return supplementSection(element('p', { className: 'supplement-content' }, content || '目前沒有現場補充資訊。'));
}

function showJudgeForm(judge, person, formPanel, goldenPanel) {
  const photo = photoSection(person, 'photos/' + person.id, judgeToken, { readOnly: judge.stage !== 'interview' });
  const supplement = readOnlySupplement(person.supplement);
  const notice = button('有現場補充資訊 · 查看第五部分', () => {
    questionnaire.open = true;
    supplement.open = true;
    supplement.querySelector('summary').focus();
    supplement.scrollIntoView({ block: 'nearest' });
  }, 'supplement-link');
  const defaultOpenIndex = judge.stage === 'audition' ? 1 : judge.stage === 'interview' ? 0 : null;
  const questionnaire = element('details', { className: 'judge-questionnaire' },
    element('summary', {}, '查看報名問卷'),
    renderQuestionnaire(person.answers, supplement, { openIndex: defaultOpenIndex }));
  notice.hidden = !person.supplement;
  function updateSupplements(supplements) {
    const text = supplements[person.id] ?? '';
    if (text === person.supplement) return;
    person.supplement = text;
    supplement.querySelector('p').textContent = text || '目前沒有現場補充資訊。';
    notice.hidden = !text;
  }
  app.replaceChildren(button('← 返回應試名單', () => { if (mayLeave()) show(); }, 'back-button'),
    heading(queueLabel(person) + ' · ' + person.name, judgeLabel(judge)),
    judgeQueueStatus(updateSupplements, person.queueNumber),
    element('div', { className: 'columns judge-review' },
      panel(element('h2', {}, '應試資料'), photo, notice, questionnaire),
      element('div', {}, formPanel, goldenPanel)));
}

async function enterStaff(password) {
  const permissions = await api('staff-access', '', { password });
  if (!permissions[workspace]) throw new Error('此密碼不適用於這個入口。');
  access = true;
  if (workspace === 'judge') {
    staffPassword = password;
    sessionStorage.setItem(passwordStorageKey, password);
  } else {
    adminKey = permissions.token;
    sessionStorage.setItem(adminSessionKey, adminKey);
  }
  staffNav.hidden = false;
  await show();
}

function showStaffLogin() {
  staffNav.hidden = true;
  if (workspace === 'judge' && !judgeStage) {
    app.replaceChildren(
      element('div', { className: 'page-heading' },
        element('h1', {}, '考官專區'),
        element('p', { className: 'page-subtitle' }, '請選擇負責的組別。')),
      element('div', { className: 'home-list narrow' },
        Object.entries(judgeStages).map(([stage, title]) =>
          element('a', { className: 'portal-row', href: '?stage=' + stage },
            element('div', { className: 'portal-row-main' },
              element('div', {},
                element('span', { className: 'portal-title' }, title + '考官'),
                element('span', { className: 'portal-desc' }, stage === 'audition' ? '試唱評分、音域與聲部' : '查看問卷與面談紀錄'))),
            element('span', { className: 'portal-arrow', ariaHidden: 'true' }, '→')))));
    return;
  }
  const password = element('input', { type: 'password', required: true, autocomplete: 'current-password', placeholder: '請輸入入口密碼' });
  const title = workspace === 'judge' ? judgeStages[judgeStage] + '考官' : '工作人員';
  const card = panel(formWith(() => enterStaff(password.value), label(title + '密碼', password), submit('登入')));
  card.classList.add('narrow');
  app.replaceChildren(element('div', { className: 'page-heading' }, element('h1', {}, title + '登入')), card);
}

function dataTable(headers, rows, wrapColumns = [], className = '', hiddenColumns = new Set()) {
  const head = element('thead', {}, element('tr', {}, headers.map(value =>
    element('th', { scope: 'col', hidden: hiddenColumns.has(value) }, value))));
  const body = element('tbody', {}, rows.map(row => element('tr', {}, row.map((value, index) =>
    element('td', { hidden: hiddenColumns.has(headers[index]) }, wrapColumns.includes(headers[index])
      ? element('div', { className: 'wrapped-review-text' }, value) : value)))));
  const wide = headers.length - hiddenColumns.size > 4;
  const region = element('div', { className: ['table-scroll', wide && 'wide-table', className].filter(Boolean).join(' '), tabIndex: 0,
    role: 'region', ariaLabel: wide ? '可橫向捲動的資料表' : '資料表' },
    element('table', {}, head, body));
  return wide ? element('div', { className: 'table-container' }, element('small', { className: 'table-swipe-hint' }, '左右滑動可查看全部欄位'), region) : region;
}

function columnSelector(key, headers, onChange, defaultHidden = []) {
  const storageKey = 'choir-hidden-columns-' + key;
  const hiddenColumns = new Set(headers.filter(header => defaultHidden.includes(header)));
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) {
      hiddenColumns.clear();
      headers.filter(header => saved.includes(header)).forEach(header => hiddenColumns.add(header));
    }
  } catch {
    // Column choices remain usable when browser storage is unavailable.
  }
  const controls = element('details', { className: 'table-column-options' },
    element('summary', {}, '顯示欄位'),
    element('div', { className: 'table-column-options-list' }, headers.map(header => {
      const input = element('input', { type: 'checkbox', checked: !hiddenColumns.has(header) });
      input.onchange = () => {
        if (input.checked) hiddenColumns.delete(header);
        else hiddenColumns.add(header);
        try {
          localStorage.setItem(storageKey, JSON.stringify([...hiddenColumns]));
        } catch {
          // Keep the current selections for this view.
        }
        onChange();
      };
      return element('label', { className: 'confirmation' }, input, header);
    })));
  return { controls, hiddenColumns };
}

function selectableTable(key, headers, wrapColumns, className, emptyMessage, defaultHidden = []) {
  const content = element('div');
  let rows = [];
  const { controls, hiddenColumns } = columnSelector(key, headers, render, defaultHidden);
  function render() {
    const message = hiddenColumns.size === headers.length ? '請勾選至少一個要顯示的欄位。' : emptyMessage;
    const table = rows.length && hiddenColumns.size < headers.length
      ? dataTable(headers, rows, wrapColumns, className, hiddenColumns)
      : message ? element('p', { className: 'muted', role: 'status' }, message) : null;
    content.replaceChildren(...(table ? [table] : []));
  }
  return { controls, content, setRows(nextRows) { rows = nextRows; render(); } };
}

function download(filename, rows) {
  const csv = rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
  downloadBlob(filename, new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const link = element('a', { href: url, download: filename });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function queueControls(queues) {
  const queueLink = element('a', { href: '/queue', target: '_blank', rel: 'noopener', className: 'action-link compact-button right' }, '公開叫號頁 ↗');
  const heading = element('div', { className: 'row queue-section-header' }, element('h2', {}, '現場叫號'), queueLink);
  const status = element('p', { role: 'status', className: 'muted queue-control-status' });
  const syncStatus = element('p', { role: 'status', className: 'muted queue-control-status' });
  const grid = element('div', { className: 'queue-grid' });
  const controls = element('div', { className: 'stack' }, heading, status, syncStatus, grid);
  const format = person => person ? number(person.number) + ' 號 · ' + person.name : '—';
  let busy = false;
  let polling = false;
  let operation = 0;
  const actionNames = { advance: '下一位', skip: '過號', return: '插入過號', rejoin: '重新加入佇列' };
  const rejoinSelection = {};
  const insertSelection = {};
  const queueDetails = {};

  function queueDisclosure(stage, key, title, ...content) {
    const id = stage + '-' + key;
    const details = element('details', { className: 'queue-disclosure', open: queueDetails[id] ?? false },
      element('summary', {}, title), content);
    details.ontoggle = () => {
      if (details.isConnected) queueDetails[id] = details.open;
    };
    return details;
  }

  async function change(stage, action, applicant, before) {
    const revision = queues[stage].revision;
    busy = true;
    operation++;
    render();
    try {
      queues = await api('queue', adminKey, { stage, action, applicant, before, revision });
      syncStatus.textContent = '';
      if (action === 'return') delete insertSelection[stage];
      status.textContent = action === 'undo' ? '已撤銷叫號操作。' :
        action === 'return' ? '已插入候位順序。' : '';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  }

  function stageControls(stage, title) {
    const queue = queues[stage];
    const waiting = queue.waiting;
    const advance = button('下一位', () => change(stage, 'advance'), 'primary');
    const skip = button('過號', () => change(stage, 'skip'));
    const undo = button('撤銷上一步', () => {
      if (confirm('要撤銷「' + actionNames[queue.undoAction] + '」嗎？')) change(stage, 'undo');
    });
    advance.disabled = busy || (!queue.current && !queue.next);
    skip.disabled = busy || !queue.current;
    undo.disabled = busy || !queue.undoAction;
    const selection = insertSelection[stage] ??= {};
    const skipped = element('select', { required: true, disabled: busy }, option('', '選擇過號應試者'),
      queue.skipped.map(person => option(person.id, format(person))));
    const positions = queue.insertBefore ?? [];
    const before = element('select', { required: true, disabled: busy }, option('', '選擇插入位置'),
      positions.map((person, index) => option(person.id,
        index === 0 ? '下一位 · 在 ' + format(person) + ' 前' : '在 ' + format(person) + ' 前')),
      option('end', positions.length ? '排到最後' : '下一位'));
    skipped.value = selection.applicant ?? '';
    before.value = selection.before ?? '';
    const insert = submit('插入候位');
    function updateInsert() {
      selection.applicant = skipped.value;
      selection.before = before.value;
      insert.disabled = busy || !skipped.value || !before.value;
    }
    skipped.onchange = before.onchange = updateInsert;
    updateInsert();
    const insertForm = element('form', { className: 'stack' },
      label('過號應試者', skipped), label('插入位置', before), insert);
    insertForm.onsubmit = event => {
      event.preventDefault();
      if (!insert.disabled) change(stage, 'return', Number(skipped.value),
        before.value === 'end' ? null : Number(before.value));
    };
    const rejoinable = queue.rejoinable;
    const choices = element('select', { required: true }, option('', '選擇應試者'),
      rejoinable.map(person => option(person.id, format(person))));
    choices.value = rejoinable.some(person => String(person.id) === rejoinSelection[stage]) ? rejoinSelection[stage] : '';
    choices.disabled = busy;
    const rejoin = submit('重新加入佇列');
    rejoin.disabled = busy || !choices.value;
    choices.onchange = () => {
      rejoinSelection[stage] = choices.value;
      rejoin.disabled = !choices.value;
    };
    const rejoinForm = element('form', { className: 'stack' }, label('已叫過的應試者', choices), rejoin);
    rejoinForm.onsubmit = event => {
      event.preventDefault();
      if (!busy && choices.value) change(stage, 'rejoin', Number(choices.value));
    };
    return element('section', { className: 'panel staff-queue-stage' }, element('h3', {}, title),
      element('dl', { className: 'queue-at-a-glance' },
        element('div', {}, element('dt', {}, '目前叫號'), element('dd', {}, format(queue.current))),
        element('div', {}, element('dt', {}, '下一位'), element('dd', {}, format(queue.next)))),
      element('div', { className: 'staff-queue-actions' }, advance, skip, undo),
      queueDisclosure(stage, 'waiting', '候位順序（' + waiting.length + '）',
        waiting.length ? element('ol', { className: 'queue-order' }, waiting.map(person => element('li', {}, format(person))))
          : element('p', { className: 'muted' }, '目前沒有候位人員。')),
      queue.skipped.length ? queueDisclosure(stage, 'skipped', '插入過號（' + queue.skipped.length + '）', insertForm) : null,
      rejoinable.length ? queueDisclosure(stage, 'rejoin', '重新加入佇列（' + rejoinable.length + '）', rejoinForm) : null);
  }

  function render() {
    grid.replaceChildren(stageControls('interview', '面試'), stageControls('audition', '試唱'));
  }

  async function refreshQueue() {
    if (!controls.isConnected || busy || polling || controls.closest('[hidden]')) return;
    polling = true;
    const previousOperation = operation;
    try {
      const latest = await api('queue-control', adminKey);
      if (previousOperation !== operation) return;
      syncStatus.textContent = '';
      if (JSON.stringify(latest) !== JSON.stringify(queues)) {
        queues = latest;
        render();
      }
    } catch (error) {
      if (previousOperation === operation) syncStatus.textContent = error.status === 409 ? error.message :
        '暫時無法更新叫號資訊，正在重試。';
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(() => {
    if (!controls.isConnected) {
      clearInterval(timer);
      return;
    }
    void refreshQueue();
  }, 3000);
  render();
  return { section: controls, refresh: refreshQueue };
}

function judgeSlotControls(stage, judgeCount) {
  const minimum = stage === 'interview' ? 0 : 1;
  const title = judgeStages[stage] + '考官名額';
  const count = element('input', {
    type: 'number', inputMode: 'numeric', min: minimum, max: 99, step: 1, required: true, value: judgeCount || (minimum === 0 ? 0 : ''),
  });
  return panel(element('h2', {}, title),
    stage === 'audition' ? element('p', { className: 'muted' }, '名額決定可登記的考官編號，評齊進度以已登記考官為準。') : null,
    formWith(async () => {
      if (count.valueAsNumber < judgeCount &&
          !confirm('要減少考官名額嗎？')) return;
      await api('judge-slots', adminKey, { stage, count: count.valueAsNumber });
      if (workspace === 'admin') await show();
      notify(title + '已更新');
    }, label('考官人數（' + minimum + '–99）', count), submit('儲存' + title)));
}

function shareLinkPanel(path, title, filename) {
  const notice = element('p', { role: 'status', className: 'muted' });
  const retry = button('重新載入 QR Code', () => load(), 'share-qr-retry');
  retry.hidden = true;
  const url = new URL(path, location.origin).href;
  const input = element('input', { type: 'url', readOnly: true, value: url });
  const copy = button('複製連結', async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        input.select();
        if (!document.execCommand('copy')) throw new Error();
      }
      notify('已複製' + title + '連結');
    } catch {
      input.focus();
      input.select();
      notify('請複製已選取的連結。');
    }
  });
  const code = element('img', { alt: title + ' QR Code', className: 'share-qr', hidden: true });
  const save = button('下載 QR Code', () => {
    element('a', { href: code.src, download: filename }).click();
  });
  const shareHtml = () => reportPage(title + '入口',
    `<article style="text-align:center"><img style="width:320px;max-width:100%" alt="QR Code" src="${code.src}">
      <p><a href="${url}">${escapeReport(url)}</a></p></article>`);
  const saveHtml = button('下載 QR Code（HTML）', () => saveReport(title + '入口', shareHtml()));
  const savePdf = button('下載 QR Code（PDF）', () => saveReportPdf(title + '入口', shareHtml()));
  save.disabled = saveHtml.disabled = savePdf.disabled = true;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const section = panel(element('h2', {}, title + '連結'),
    local ? element('p', { className: 'muted' },
      '目前使用本機網址。要分享給其他裝置，請先用它們可連線的伺服器網址開啟招生管理。') : null,
    element('div', { className: 'stack share-link-content' }, label('分享網址', input), code,
      element('div', { className: 'row' }, copy, save, saveHtml, savePdf), notice, retry));
  let loading = false;
  let loaded = false;

  async function load() {
    if (loading || loaded) return;
    loading = true;
    retry.disabled = true;
    notice.textContent = '正在產生 QR Code…';
    try {
      const { url: encodedUrl, modules } = await api('share-links', adminKey, { path });
      if (encodedUrl !== url || !modules?.length) throw new Error('無法取得這個網址的 QR Code。');
      const scale = 8;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = modules.length * scale;
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#000';
      modules.forEach((row, y) => row.forEach((dark, x) => {
        if (dark) context.fillRect(x * scale, y * scale, scale, scale);
      }));
      code.src = canvas.toDataURL('image/png');
      await code.decode();
      code.hidden = false;
      save.disabled = saveHtml.disabled = savePdf.disabled = false;
      loaded = true;
      retry.hidden = true;
      notice.textContent = '';
    } catch (error) {
      if (error.status === 401 && section.isConnected) {
        clearStaffSession();
        return;
      }
      notice.textContent = error.message || '暫時無法產生 QR Code。';
      retry.hidden = false;
    } finally {
      loading = false;
      retry.disabled = false;
    }
  }
  return { section, load };
}

function adminSections(sections, onActivate) {
  const nav = element('nav', { className: 'admin-nav', ariaLabel: '招生管理功能' });
  const pages = element('div', { className: 'admin-pages' });
  const tabs = sections.map(([id, title, ...content]) => {
    const page = element('section', { id: 'admin-' + id, ariaLabel: title }, content);
    const control = button(title, () => activate(id, true));
    control.setAttribute('aria-controls', page.id);
    return { id, page, control };
  });
  function activate(section, scrollTab = false) {
    adminSection = section;
    sessionStorage.setItem('choir-admin-section', section);
    for (const { id, page, control } of tabs) {
      const current = id === section;
      page.hidden = !current;
      control.setAttribute('aria-current', current ? 'page' : 'false');
      if (current && scrollTab) control.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
    onActivate(section);
  }
  nav.append(...tabs.map(({ control }) => control));
  pages.append(...tabs.map(({ page }) => page));
  activate(tabs.some(({ id }) => id === adminSection) ? adminSection : tabs[0].id);
  return element('div', { className: 'admin-layout' }, nav, pages);
}

function staffTimers(eventId) {
  const timers = Object.entries(timerStages).map(([stage, title]) =>
    [stage, judgeTimer(stage, title, adminKey, eventId)]);
  const { section, setLabel } = floatingTimerPanel('staff-timer-panel', '現場計時器',
    element('div', { className: 'queue-grid' }, timers.map(([, timer]) => timer.section)));
  function render() {
    const countdowns = timers.map(([, timer]) => timer.render().label).filter(Boolean);
    setLabel(countdowns.join(' · ') || '現場計時器');
  }
  const ticker = setInterval(() => {
    if (section.isConnected) render();
    else clearInterval(ticker);
  }, 250);
  return { section, sync(snapshot, sentAt) {
    for (const [stage, timer] of timers) timer.sync(snapshot?.[stage], sentAt);
    render();
  } };
}

function watchResultsStatus(request, unlocked, eventId, syncTimers, requirementsKey = null) {
  resultsStatusTimer = setTimeout(async () => {
    if (request !== viewRequest) return;
    const sentAt = performance.now();
    try {
      const status = await api('results-status', adminKey, undefined, eventId);
      if (request !== viewRequest) return;
      if (status.resultsUnlocked !== unlocked) {
        return show();
      }
      if (requirementsKey !== null && !dirty
          && JSON.stringify(status.passwordRequirements ?? {}) !== requirementsKey) {
        return show();
      }
      syncTimers?.(status.timers, sentAt);
    } catch (error) {
      if (request !== viewRequest) return;
      if (error.status === 401 || error.status === 409) return show();
      syncTimers?.();
    }
    watchResultsStatus(request, unlocked, eventId, syncTimers, requirementsKey);
  }, 5000);
}

function resultsUnlockPanel(title, description, requirePassword = true) {
  const finished = element('input', { type: 'checkbox', required: true });
  const password = requirePassword
    ? element('input', { type: 'password', required: true, autocomplete: 'off', placeholder: '請輸入團長密碼' })
    : null;
  const card = panel(element('h2', {}, title + '已鎖定'),
    element('p', { className: 'muted' }, description),
    element('p', { className: 'muted' }, '解鎖後，本場所有工作人員都可查看評分總表、錄取結果與評分紀錄。'),
    formWith(async () => {
      const payload = { finished: finished.checked };
      if (requirePassword) payload.password = password.value;
      await api('results-unlock', adminKey, payload);
      await show();
    }, element('label', { className: 'confirmation' }, finished, '我確認本場測試已結束'),
    requirePassword ? label('團長密碼', password) : null, submit('解鎖' + title)));
  card.classList.add('unlock-panel');
  return card;
}

function drawScoreChart(container, scores, maxScore, judgeCount) {
  if (!scores.length) {
    container.replaceChildren(element('p', { className: 'muted' }, '目前篩選範圍內沒有分數可比較。'));
    return;
  }
  const bars = scores.map(({ person, score }) => {
    const name = number(person.id) + ' · ' + person.name;
    const progress = person.reviews.length < judgeCount
      ? element('small', {}, '未評齊 ' + person.reviews.length + ' / ' + judgeCount) : null;
    return element('li', { className: 'total-bar-row' },
      element('div', { className: 'total-bar-label' }, element('strong', {}, name), progress),
      element('meter', { className: 'total-bar', min: 0, max: maxScore, value: score, ariaLabel: name }),
      element('span', { className: 'total-bar-value' }, score.toFixed(2)));
  });
  container.replaceChildren(element('ul', { className: 'total-bars' }, bars));
}

function judgeReviewDetails(judges, applicants) {
  const names = new Map(judges.map(judge => [judge.id, judge.name]));
  const headers = ['報名編號', '稱呼', '考官編號', '考官姓名', ...config.items, '合計', 'Golden', ...config.notes.slice(0, 5), '更新時間（UTC）'];
  const groups = new Map();
  for (const person of applicants) {
    for (const review of person.reviews) {
      if (!groups.has(review.judge)) groups.set(review.judge, []);
      groups.get(review.judge).push([
        number(person.id), person.name, number(review.judge), names.get(review.judge) ?? '', ...review.scores,
        review.scores.reduce((sum, score) => sum + score, 0), review.golden ? '是' : '', ...review.notes.slice(0, 5), review.updated,
      ]);
    }
  }
  const ordered = [...groups].sort(([first], [second]) => first - second);
  const sections = ordered.map(([id, rows]) => {
    const name = names.get(id);
    const title = number(id) + ' 號考官' + (name ? ' · ' + name : '');
    const records = rows.map(([applicantNumber, applicant, , , ...values]) => {
      const fields = headers.slice(4).map((label, index) => [label, values[index] === '' ? '—' : values[index] ?? '—']);
      const textStart = config.items.length + 2 + 4; // Scores, total, Golden, pitches and voice choices.
      const choiceFields = fields.slice(0, textStart);
      const choices = dataTable(choiceFields.map(([label]) => label), [choiceFields.map(([, value]) => value)]);
      const comments = element('dl', { className: 'judge-review-fields' },
        fields.slice(textStart).map(([label, value]) => element('div', {},
          element('dt', {}, label), element('dd', {}, value))));
      return element('details', { className: 'judge-review-record', open: rows.length === 1 },
        element('summary', {}, applicantNumber + ' · ' + applicant), choices, comments);
    });
    return element('details', { className: 'judge-detail' },
      element('summary', {}, element('strong', {}, title), element('small', {}, ' · ' + rows.length + ' 筆評分')),
      element('div', { className: 'stack' }, records),
      element('div', { className: 'row metrics' },
        reportButtons(number(id) + ' 號考官明細', headers, () => rows)));
  });
  const detail = panel(element('h2', {}, '考官評分明細'),
    sections.length ? element('div', { className: 'stack' }, sections) : element('p', {}, '尚未收到考官評分。'));
  return { detail, downloadAll: reportButtons('全部考官明細', headers, () => ordered.flatMap(([, rows]) => rows)) };
}

function reviewLogPanel(eventId) {
  const title = '評分紀錄';
  const endpoint = 'review-log';
  const headers = ['送出時間（UTC）', '考官', '應試者',
    ...config.items, '合計', ...config.notes.slice(0, 5)];
  const table = selectableTable(endpoint, headers, ['總評'], 'review-log-table');
  const status = element('p', { className: 'muted', role: 'status' });
  const refresh = button('更新' + title, () => load());
  const older = button('載入較早紀錄', () => load(nextBefore));
  older.hidden = true;
  let rows = [];
  const exports = reportButtons('已載入的評分紀錄', headers, () => rows);
  const section = panel(element('h2', {}, title),
    element('div', { className: 'row metrics' }, refresh, ...exports), table.controls, status, table.content,
    element('div', { className: 'row metrics' }, older));
  let entries = [];
  let nextBefore;

  async function load(before) {
    if (!section.isConnected || refresh.disabled) return;
    refresh.disabled = older.disabled = true;
    status.textContent = '載入中…';
    try {
      const result = await api(endpoint + (before ? '?before=' + before : ''), adminKey, undefined, eventId);
      if (!section.isConnected) return;
      entries = before ? entries.concat(result.entries) : result.entries;
      nextBefore = result.nextBefore;
      rows = entries.map(entry => [entry.submittedAt, number(entry.judge) + ' · ' + entry.judgeName,
        number(entry.applicant) + ' · ' + entry.applicantName,
        ...entry.scores, entry.scores.reduce((sum, score) => sum + score, 0), ...entry.notes.slice(0, 5)]);
      table.setRows(rows);
      older.hidden = !nextBefore;
      status.textContent = rows.length ? '已顯示 ' + rows.length + ' 筆。' : '目前沒有紀錄。';
    } catch (error) {
      if (!section.isConnected) return;
      if ([401, 403, 409].includes(error.status)) {
        rows = [];
        table.setRows([]);
        await show();
      } else {
        status.textContent = error.message;
      }
    } finally {
      refresh.disabled = older.disabled = false;
    }
  }

  return { section, open: () => { if (nextBefore === undefined) void load(); } };
}

function admissionsPanel(applicants, admissions, admissionSecondVoices) {
  const title = element('h2', {}, '錄取結果');
  const updateRequired = '目前的伺服器版本尚未支援儲存錄取名單，請聯絡管理員更新部署。';
  if (admissions == null || admissionSecondVoices == null) {
    return panel(title, element('p', { role: 'status' }, updateRequired));
  }
  if (!applicants.length) return panel(title, element('p', {}, '目前沒有應試資料。'));
  const admittedHeaders = ['報名編號', '稱呼', '第一順位', '第二順位', 'Email'];
  const unadmittedHeaders = ['報名編號', '稱呼', 'Email'];
  let admittedRows = [];
  let unadmittedRows = [];
  let csvRows = [];
  const exportBar = element('div', { className: 'row metrics' },
    button('下載錄取結果（CSV）', () => download('錄取結果.csv', csvRows), 'compact-button ghost'),
    button('下載錄取結果（HTML）', () => saveReport('錄取結果', admissionsReport(admittedRows, unadmittedRows)), 'compact-button ghost'),
    button('下載錄取結果（PDF）', () => saveReportPdf('錄取結果', admissionsReport(admittedRows, unadmittedRows)), 'compact-button ghost'));
  const { controls: columnControls, hiddenColumns } = columnSelector('admissions', admittedHeaders, renderSaved);
  const savedList = element('div', { className: 'stack', ariaLive: 'polite' });
  function renderGroupTable(headers, rows, emptyMessage) {
    if (!rows.length) return element('p', { className: 'muted' }, emptyMessage);
    const tableHidden = new Set(headers.filter(header => hiddenColumns.has(header)));
    if (tableHidden.size === headers.length) {
      return element('p', { className: 'muted', role: 'status' }, '請勾選至少一個要顯示的欄位。');
    }
    return dataTable(headers, rows, [], 'admission-table admission-result-table', tableHidden);
  }
  function renderSaved() {
    const admittedPeople = applicants.filter(person => Object.hasOwn(admissions, person.id));
    const unadmittedPeople = applicants.filter(person => !Object.hasOwn(admissions, person.id));
    admittedRows = admittedPeople.map(person => [
      number(person.id), person.name, admissions[person.id], admissionSecondVoices[person.id] ?? '—', person.email || '—',
    ]);
    unadmittedRows = unadmittedPeople.map(person => [
      number(person.id), person.name, person.email || '—',
    ]);
    csvRows = [
      ['錄取結果', '報名編號', '稱呼', '第一順位', '第二順位', 'Email'],
      ...admittedPeople.map(person => [
        '錄取', number(person.id), person.name, admissions[person.id], admissionSecondVoices[person.id] ?? '', person.email || '',
      ]),
      ...unadmittedPeople.map(person => [
        '沒錄取', number(person.id), person.name, '', '', person.email || '',
      ]),
    ];
    function emailCopyRow(groupLabel, people) {
      const emails = [...new Set(people.map(person => (person.email || '').trim()).filter(Boolean))];
      if (!emails.length) return null;
      const emailLine = emails.join(', ');
      const input = element('input', {
        type: 'text',
        readOnly: true,
        value: emailLine,
        ariaLabel: groupLabel + '全部 Email',
        onfocus: () => input.select(),
      });
      const copy = button('複製全部 Email', async () => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(emailLine);
          } else {
            input.select();
            if (!document.execCommand('copy')) throw new Error();
          }
          notify('已複製' + groupLabel + '全部 Email');
        } catch {
          input.focus();
          input.select();
          notify('請複製已選取的 Email。');
        }
      }, 'compact-button ghost');
      return element('div', { className: 'admission-email-copy' },
        element('small', { className: 'muted' }, '全部 Email（' + emails.length + ' 筆）'),
        element('div', { className: 'admission-email-copy-row' }, input, copy));
    }
    const admittedSection = element('section', { className: 'admission-group' },
      element('h3', {}, '錄取者（' + admittedRows.length + ' 人）'),
      renderGroupTable(admittedHeaders, admittedRows, '目前沒有已儲存的錄取者。'),
      emailCopyRow('錄取者', admittedPeople));
    const unadmittedSection = element('section', { className: 'admission-group' },
      element('h3', {}, '沒錄取者（' + unadmittedRows.length + ' 人）'),
      renderGroupTable(unadmittedHeaders, unadmittedRows, '目前沒有沒錄取者。'),
      emailCopyRow('沒錄取者', unadmittedPeople));
    savedList.replaceChildren(admittedSection, unadmittedSection);
  }
  renderSaved();
  const choices = applicants.map(person => {
    const name = number(person.id) + ' · ' + person.name;
    const selected = element('input', { type: 'checkbox', className: 'admission-checkbox',
      checked: Object.hasOwn(admissions, person.id),
      ariaLabel: '錄取 ' + name });
    const voice = element('select', { ariaLabel: name + '的最終聲部第一順位' },
      option('', '請選擇'), config.voices.map(value => option(value, value)));
    const secondVoice = element('select', { ariaLabel: name + '的最終聲部第二順位' },
      option('', '未選擇'), config.voices.map(value => option(value, value)));
    voice.value = admissions[person.id] ?? '';
    secondVoice.value = admissionSecondVoices[person.id] ?? '';
    function update() {
      voice.disabled = !selected.checked;
      voice.required = selected.checked;
      secondVoice.disabled = !selected.checked || !voice.value;
      if (secondVoice.value === voice.value) secondVoice.value = '';
      for (const choice of secondVoice.options) {
        choice.disabled = Boolean(choice.value && choice.value === voice.value);
      }
    }
    selected.onchange = voice.onchange = update;
    update();
    return { person, selected, voice, secondVoice };
  });
  const editor = element('details', { open: !Object.keys(admissions).length },
    element('summary', {}, '編輯錄取名單'),
    formWith(async () => {
      const admitted = choices.filter(choice => choice.selected.checked);
      const selected = Object.fromEntries(admitted.map(({ person, voice }) => [person.id, voice.value]));
      const secondVoices = Object.fromEntries(admitted.filter(({ secondVoice }) => secondVoice.value)
        .map(({ person, secondVoice }) => [person.id, secondVoice.value]));
      try {
        ({ admissions, admissionSecondVoices } = await api('results', adminKey, {
          previous: admissions, admissions: selected,
          previousSecondVoices: admissionSecondVoices, admissionSecondVoices: secondVoices,
        }));
      } catch (error) {
        if (error.status === 400 && error.message === '操作有誤。') throw new Error(updateRequired);
        throw error;
      }
      renderSaved();
      notify('已儲存最終錄取名單');
    }, dataTable(['錄取', '應試者', '最終聲部'], choices.map(({ person, selected, voice, secondVoice }) =>
      [selected, element('div', { className: 'stack admission-person' },
        element('span', {}, number(person.id) + ' · ' + person.name),
        person.email ? element('small', { className: 'muted' }, person.email) : null),
        element('div', { className: 'stack admission-voices' }, label('第一順位', voice), label('第二順位', secondVoice))]),
    [], 'admission-table admission-editor'),
    submit('儲存錄取名單')));
  return panel(title, exportBar, columnControls, savedList, editor);
}

function applicantRosterPanel(applicants, onChange) {
  const progress = element('small', { className: 'right' });
  const eventId = config.event.id;
  const header = element('div', { className: 'row' },
    element('h2', {}, '應試名單'),
    applicants.length ? progress : null);
  if (!applicants.length) return panel(header, element('p', { className: 'muted' }, '目前沒有應試資料。'));

  const search = element('input', { type: 'search', placeholder: '搜尋編號、號碼或稱呼…', ariaLabel: '搜尋應試者' });
  const list = element('div', { className: 'admin-roster-list' });

  function renderCards() {
    progress.textContent = '已報到 ' + applicants.filter(person => person.queueNumber != null).length + ' / ' + applicants.length;
    const query = search.value.trim().toLowerCase();
    const matches = applicants.filter(person =>
      !query ||
      number(person.id).includes(query) ||
      (person.queueNumber != null && number(person.queueNumber).includes(query)) ||
      person.name.toLowerCase().includes(query));
    list.replaceChildren(...matches.map(person => {
      const action = person.cancelled ? '恢復面試' : '取消面試';
      const change = button(action, async () => {
        if (!confirm('確定要為「' + person.name + '」' + action + '？')) return;
        change.disabled = true;
        try {
          const { cancelled } = await api('applicant-status', adminKey, { applicant: person.id, cancelled: !person.cancelled }, eventId);
          person.cancelled = cancelled;
          if (cancelled) person.finished = false;
          renderCards();
          onChange();
          notify(person.name + '已' + (person.cancelled ? '恢復面試' : '取消面試'));
        } catch (error) {
          notify(error.message);
          change.disabled = false;
        }
      }, 'compact-button ghost');
      change.setAttribute('aria-label', person.name + ' · ' + action);

      let checkIn = null;
      if (person.queueNumber == null && !person.cancelled) {
        checkIn = button('協助報到', async () => {
          if (!confirm('確定要為「' + person.name + '」報到？')) return;
          checkIn.disabled = true;
          try {
            const { queueNumber } = await api('staff-check-in', adminKey, { applicant: person.id }, eventId);
            person.queueNumber = queueNumber;
            renderCards();
            onChange();
            notify(person.name + '已報到，叫號號碼為 ' + number(queueNumber) + ' 號。');
          } catch (error) {
            notify(error.message);
            checkIn.disabled = false;
          }
        }, 'compact-button primary');
        checkIn.setAttribute('aria-label', person.name + ' · 協助報到');
      }

      const finishAction = person.finished ? '撤銷面試結束' : '標記面試結束';
      const finish = person.cancelled || person.queueNumber == null ? null : button(finishAction, async () => {
        if (!confirm('確定為「' + person.name + '」' + finishAction + '？考生頁面將' +
          (person.finished ? '隱藏' : '顯示') + '面試結束訊息。')) return;
        finish.disabled = true;
        try {
          const result = await api('applicant-status', adminKey, { applicant: person.id, finished: !person.finished }, eventId);
          person.finished = result.finished;
          renderCards();
        } catch (error) {
          notify(error.message);
          finish.disabled = false;
        }
      }, 'compact-button');
      const queueTag = person.cancelled
        ? element('span', { className: 'badge badge-danger' }, '已取消')
        : person.queueNumber != null
          ? element('span', { className: 'badge badge-success' }, '叫號 ' + number(person.queueNumber) + ' 號')
          : element('span', { className: 'muted admin-roster-status' }, '尚未報到');

      return element('article', { className: 'admin-roster-item' + (person.cancelled ? ' is-cancelled' : '') },
        element('div', { className: 'admin-roster-top' },
          element('div', { className: 'admin-roster-id' },
            element('span', { className: 'admin-roster-num' }, '#' + number(person.id)),
            questionnaireLink(person.id, person.name)),
          queueTag),
        element('div', { className: 'admin-roster-actions' }, checkIn,
          person.finished ? element('span', { className: 'badge badge-success' }, '面試已結束') : null,
          finish, change));
    }));
    if (!matches.length) list.append(element('p', { className: 'muted' }, '沒有符合條件的應試者。'));
  }

  search.oninput = renderCards;
  renderCards();
  return panel(header, element('div', { className: 'stack' }, search, list));
}

function questionnaireSettings(fields) {
  const summary = element('summary', {}, '問卷欄位顯示設定');
  if (!fields.length) {
    return panel(element('details', {}, summary, element('p', {}, '匯入問卷後即可選擇要顯示的欄位。')));
  }
  const selections = [];
  const changed = () => selections.filter(({ field, control }) => field.visible !== control.checked);
  const save = submit('儲存顯示設定');
  save.disabled = true;
  const groups = questionnaireSections(fields, field => field.label).filter(([, entries]) => entries.length)
    .map(([title, entries]) => element('fieldset', { className: 'questionnaire-settings' },
      element('legend', {}, title), entries.map(field => {
        const control = element('input', { type: 'checkbox', checked: field.visible });
        selections.push({ field, control });
        control.onchange = () => { save.disabled = !changed().length; };
        return element('label', { className: 'confirmation' }, control, field.label);
      })));
  const form = formWith(async () => {
    const visibility = Object.fromEntries(changed().map(({ field, control }) => [field.key, control.checked]));
    for (const { control } of selections) control.disabled = true;
    try {
      await api('questionnaire-fields', adminKey, { visibility });
      await show();
      notify('問卷欄位顯示設定已儲存');
    } finally {
      for (const { control } of selections) control.disabled = false;
    }
  }, element('p', { className: 'muted' }, '勾選會顯示在問卷上的欄位。設定套用至工作人員、考官與面試者的問卷頁面。'),
  ...groups, save);
  return panel(element('details', {}, summary, form));
}

function eventManagement({ events, activeEvent }, passwordRequirements = {}) {
  const requireActivate = passwordRequirements.event_activate !== false;
  const requireCreate = passwordRequirements.event_create !== false;
  const requireEdit = passwordRequirements.event_edit !== false;
  const select = element('select', {}, events.filter(event => !event.archived).map(event => option(event.id, event.name)));
  select.value = activeEvent;
  const switchPassword = requireActivate ? element('input', { type: 'password', required: true, autocomplete: 'off' }) : null;
  const activate = formWith(async () => {
    const selected = events.find(event => event.id === select.value);
    if (!selected || selected.id === activeEvent) return;
    if (!confirm('要切換到「' + selected.name + '」嗎？報到、叫號與考官頁會切換到該場。')) return;
    const payload = { action: 'activate', event: selected.id, previous: activeEvent };
    if (requireActivate) payload.password = switchPassword.value;
    await api('events', adminKey, payload);
    await show();
    notify('已切換至「' + selected.name + '」');
  }, label('使用中的場次', select), requireActivate ? label('團長密碼', switchPassword) : null, submit('切換場次'));
  const name = element('input', { required: true, maxLength: 80, autocomplete: 'off' });
  const createPassword = requireCreate ? element('input', { type: 'password', required: true, autocomplete: 'off' }) : null;
  const create = formWith(async () => {
    const payload = { action: 'create', name: name.value.trim() };
    if (requireCreate) payload.password = createPassword.value;
    const { event } = await api('events', adminKey, payload);
    await show();
    notify('已新增「' + event.name + '」');
  }, label('場次名稱', name), requireCreate ? label('團長密碼', createPassword) : null, submit('新增場次'));
  const editEvent = element('select', {}, events.map(event =>
    option(event.id, event.name + (event.archived ? '（已封存）' : ''))));
  editEvent.value = activeEvent;
  const rename = element('input', { required: true, maxLength: 80, autocomplete: 'off' });
  const editPassword = requireEdit ? element('input', { type: 'password', required: true, autocomplete: 'off' }) : null;
  const archive = button('封存', async () => {
    if (requireEdit && !editPassword.reportValidity()) return;
    const selected = events.find(event => event.id === editEvent.value);
    archive.disabled = true;
    try {
      const payload = { action: selected.archived ? 'restore' : 'archive', event: selected.id };
      if (requireEdit) payload.password = editPassword.value;
      await api('events', adminKey, payload);
      await show();
      notify(selected.archived ? '已解除封存' : '已封存場次');
    } catch (error) {
      notify(error.message);
      updateEditor();
    }
  });
  function updateEditor() {
    const selected = events.find(event => event.id === editEvent.value);
    rename.value = selected.name;
    archive.textContent = selected.archived ? '解除封存' : '封存';
    archive.disabled = selected.id === activeEvent;
  }
  editEvent.onchange = updateEditor;
  updateEditor();
  const edit = formWith(async () => {
    const payload = { action: 'rename', event: editEvent.value, name: rename.value.trim() };
    if (requireEdit) payload.password = editPassword.value;
    await api('events', adminKey, payload);
    await show();
    notify('已更新場次名稱');
  }, label('場次', editEvent), label('名稱', rename), requireEdit ? label('團長密碼', editPassword) : null,
  element('div', { className: 'row' }, submit('重新命名'), archive));
  return [panel(element('h2', {}, '切換場次'), activate),
    panel(element('h2', {}, '新增場次'), element('p', { className: 'muted' },
      '新增後，請切換到該場次，再匯入該場的應試名單。'), create),
    panel(element('h2', {}, '重新命名與封存'), edit)];
}

function currentScoreExclusions() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('choir-score-exclusions:' + config.event.id));
    if (saved && Array.isArray(saved.judges)) {
      return { judges: new Set(saved.judges), lowest: saved.lowest === true, highest: saved.highest === true };
    }
  } catch {}
  return { judges: new Set(), lowest: false, highest: false };
}

function scoresForResults(person, excludedJudges, dropLowest, dropHighest) {
  const lowest = Number(dropLowest);
  const highest = Number(dropHighest);
  let reviews = person.reviews.filter(review => !excludedJudges.has(review.judge)).map(review => ({
    ...review, total: review.scores.reduce((sum, score) => sum + score, 0),
  }));
  if ((lowest || highest) && reviews.length > lowest + highest) {
    reviews.sort((a, b) => a.total - b.total || a.judge - b.judge);
    reviews = reviews.slice(lowest, reviews.length - highest);
  }
  const means = reviews.length ? config.items.map((_, i) =>
    reviews.reduce((sum, review) => sum + review.scores[i], 0) / reviews.length) : null;
  const total = reviews.length ? reviews.reduce((sum, review) => sum + review.total, 0) / reviews.length : null;
  return { ...person, means, total, countedReviews: reviews.length };
}

const escapeReport = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function resultsReport({ applicants, judges }, exclusions) {
  const escape = escapeReport;
  const audition = judges.filter(judge => judge.stage === 'audition');
  const people = applicants.map(person => scoresForResults(person, exclusions.judges, exclusions.lowest, exclusions.highest))
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.id - b.id);
  const complete = people.filter(p => audition.length && p.reviews.length === audition.length).length;
  const rules = [
    ...audition.filter(j => exclusions.judges.has(j.id)).map(j => '排除 ' + number(j.id) + ' 號考官'),
    exclusions.highest && '剔除最高分', exclusions.lowest && '剔除最低分',
  ].filter(Boolean);
  const format = score => score?.toFixed(2) ?? '—';
  const full = config.max * config.items.length;
  let rank = 0;
  const rows = people.map((p, index) => {
    if (!index || p.total !== people[index - 1].total) rank = index + 1;
    return `<tr><td>${p.total == null ? '—' : rank}</td>
      <td><a href="#p${p.id}"><small>${number(p.id)}</small> ${escape(p.name)}</a>${p.cancelled ? '（已取消）' : ''}</td>
      ${config.items.map((_, i) => '<td>' + format(p.means?.[i]) + '</td>').join('')}
      <td class="score">${format(p.total)}<i style="width:${100 * p.total / full}%"></i></td>
      <td>${p.goldenCount || '—'}</td><td>${p.reviews.length}/${audition.length}</td><td>${p.countedReviews}</td>
      </tr>`;
  }).join('');
  const details = people.map(p => `<article id="p${p.id}">
    <h3><small>${number(p.id)}</small> ${escape(p.name)} <strong>${format(p.total)} 分</strong></h3>
    ${p.reviews.map(({ judge, notes, golden }) => {
      const [low, high, first, second, comment] = notes;
      const range = low || high ? (low || '—') + ' 至 ' + (high || '—') : '';
      const voice = [first, second].filter(Boolean).join(' → ');
      return `<section><b>${number(judge)} 號考官${golden ? ' ★ Golden' : ''}</b>
        <small>${escape([range, voice].filter(Boolean).join(' · '))}</small>
        <p>${escape(comment || '未填總評')}</p></section>`;
    }).join('') || '<p>尚無評分</p>'}</article>`).join('');
  return reportPage('試唱結果報表', `<p>依綜合分數排名，同分並列。各項滿分 ${config.max} 分，綜合滿分 ${full} 分。</p>
<aside>${[['應試名單', people.length], ['已評齊', complete], ['試唱考官', audition.length], ['已有分數', people.filter(p => p.total != null).length]]
    .map(([label, value]) => `<div>${label}<strong>${value}</strong></div>`).join('')}</aside>
<h2><em>01</em>成績總覽</h2>
<p class="note">計分設定：${rules.join('、') || '採計全部評分'}。評齊前的名次為暫列。點選姓名可跳至總評。</p>
<div class="scroll"><table class="ranking"><thead><tr>${['名次','編號／稱呼',...config.items,'綜合','Golden','已評','計分份數']
    .map(item => '<th>' + escape(item) + '</th>').join('')}</tr></thead><tbody>${rows}</tbody></table></div>
<h2><em>02</em>音域、聲部建議與總評</h2>
<p class="note">依考官原始評分列出，聲部依建議順位排列。剔除設定只影響分數與排名。</p>
${details}`);
}

function reportPage(name, content) {
  const title = escapeReport(config.event.name + ' · ' + name);
  const date = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f3ec;color:#183d38;font:15px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1160px;margin:auto;padding:4vw 3vw;overflow-wrap:anywhere}
header{border-top:6px solid #15594f;padding:22px 0}header div,h3{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}
b,small,footer{font-size:13px}small,footer,.note{color:#536962}h1,h2,h3,p{margin:0}
h1{font:700 clamp(28px,4vw,46px)/1.35 Georgia,serif;margin:16px 0 6px}
aside{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));background:#164e45;color:white;border-radius:12px;padding:20px 0}
aside div{padding:0 2vw;border-left:1px solid #ffffff40}aside div:first-child{border:none}
aside strong{display:block;font:32px Georgia,serif;color:#ffe3a5;margin-top:6px}
h2{margin:32px 0 8px;font-size:21px}em{color:#926521;font:italic 22px Georgia;margin-right:10px}
.note,footer{font-size:13px;margin:8px 0 16px}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;background:white;font-size:14px}
td,th{text-align:center;padding:12px 7px;border-bottom:1px solid #d6ded7;white-space:nowrap}
th{background:#e1eae4;font-size:13px}.ranking td:nth-child(2),.ranking td:last-child{text-align:left;white-space:normal;min-width:100px}
.records td:nth-child(2){white-space:normal;min-width:6em}
.wrap-last-col td:last-child{white-space:normal;overflow-wrap:anywhere}
.email-copy{background:white;border:1px solid #d6ded7;border-radius:8px;padding:10px 14px;margin-top:10px;display:grid;gap:4px}
.email-copy code{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#183d38;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all}
a,strong,.score{color:#116356;font-weight:700}a{text-underline-offset:4px}i{display:block;height:3px;background:#ac7c29}
article{background:white;margin:14px 0;padding:18px 24px;border-left:4px solid #246b5c}
h3{font-size:19px}h3 small,td small{color:#956721}section{border-top:1px solid #d6ded7;margin-top:10px;padding-top:10px}
section small{margin-left:12px}section p{white-space:pre-wrap;margin-top:4px;color:#293d38}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-bottom:0}
dt{font-size:12px;color:#536962}dd{margin:0;white-space:pre-wrap}dl .wide{grid-column:1/-1}
@media(max-width:650px){main{padding:18px}aside{grid-template-columns:1fr 1fr;gap:16px}aside div{padding-left:16px;border:none}article{padding:14px}}
@page{size:A4 landscape;margin:12mm}
@media print{body{background:white;font-size:11pt}main{padding:0;max-width:none}.scroll{overflow:visible}
aside{color:#183d38;background:white;border:1px solid #aaa;padding:8px}aside strong{color:inherit;font-size:22px}
td,th{padding:6px 3px;font-size:9pt}.ranking td:nth-child(2),.ranking td:last-child{min-width:0;max-width:36mm}
a{text-decoration:none}tr,section,article,.email-copy{break-inside:avoid}h2,h3{break-after:avoid}article,.email-copy{border:1px solid #aaa}header{padding:10px 0}h1{font-size:26px}}
</style></head><body><main>
<header><div><b>G 大調合唱團　／　甄選紀錄</b><small>匯出時間　${date}（台北）</small></div>
<h1>${title}</h1></header>
${content}<footer>G 大調合唱團　·　${title}　／　${date}</footer></main></body></html>`;
}

function tableReport(name, headers, rows) {
  const cells = values => values.map(value => '<td>' + escapeReport(value) + '</td>').join('');
  const privateNotes = headers.includes('面談內容');
  const content = headers.length > 12 || privateNotes
    ? rows.map(row => `<article><h3>${escapeReport(row[privateNotes ? 1 : 0])} · ${escapeReport(row[privateNotes ? 2 : 1])}</h3>
      <dl>${headers.map((header, i) => `<div class="${['總評', '面談內容'].includes(header) ? 'wide' : ''}"><dt>${escapeReport(header)}</dt><dd>${escapeReport(row[i] || (row[i] === 0 ? 0 : '—'))}</dd></div>`).join('')}</dl></article>`).join('')
    : `<div class="scroll"><table class="records"><thead><tr>${headers.map(h => '<th>' + escapeReport(h) + '</th>').join('')}</tr></thead>
      <tbody>${rows.map(row => '<tr>' + cells(row) + '</tr>').join('')}</tbody></table></div>`;
  return reportPage(name, `<p class="note">${privateNotes ? '私人紀錄，請妥善保管。' : ''}共 ${rows.length} 筆</p>${content}`);
}

function admissionsReport(admittedRows, unadmittedRows) {
  const admittedHeaders = ['報名編號', '稱呼', '第一順位', '第二順位', 'Email'];
  const unadmittedHeaders = ['報名編號', '稱呼', 'Email'];
  const renderTable = (headers, rows, emptyText) => rows.length
    ? `<div class="scroll"><table class="records wrap-last-col"><thead><tr>${headers.map(h => '<th>' + escapeReport(h) + '</th>').join('')}</tr></thead>
      <tbody>${rows.map(row => '<tr>' + row.map(v => '<td>' + escapeReport(v) + '</td>').join('') + '</tr>').join('')}</tbody></table></div>`
    : `<p class="note">${escapeReport(emptyText)}</p>`;
  const renderEmailCopy = (headers, rows) => {
    const emailIndex = headers.indexOf('Email');
    const emails = [...new Set(rows.map(row => String(row[emailIndex] ?? '').trim()).filter(v => v && v !== '—'))];
    return emails.length
      ? `<div class="email-copy"><b>全部 Email（${emails.length} 筆，點選即可全選複製）</b><code>${escapeReport(emails.join(', '))}</code></div>`
      : '';
  };
  const total = admittedRows.length + unadmittedRows.length;
  return reportPage('錄取結果', `<aside>${[['應試人數', total], ['錄取人數', admittedRows.length], ['沒錄取人數', unadmittedRows.length]]
    .map(([label, value]) => `<div>${label}<strong>${value}</strong></div>`).join('')}</aside>
<h2><em>01</em>錄取者</h2>
<p class="note">共 ${admittedRows.length} 人</p>
${renderTable(admittedHeaders, admittedRows, '目前沒有錄取者。')}
${renderEmailCopy(admittedHeaders, admittedRows)}
<h2><em>02</em>沒錄取者</h2>
<p class="note">共 ${unadmittedRows.length} 人</p>
${renderTable(unadmittedHeaders, unadmittedRows, '目前沒有沒錄取者。')}
${renderEmailCopy(unadmittedHeaders, unadmittedRows)}`);
}

let activePrintFrame = null;

function saveReport(name, html) {
  downloadBlob(config.event.name + '-' + name + '.html', new Blob([html], { type: 'text/html;charset=utf-8' }));
}

function saveReportPdf(name, html) {
  activePrintFrame?.remove();
  const frame = element('iframe', {
    className: 'print-report-frame',
    title: name,
    ariaHidden: 'true',
  });
  activePrintFrame = frame;
  const previousTitle = document.title;
  const pdfTitle = config.event.name + '-' + name;
  let cleaned = false;
  let fallbackTimer = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (fallbackTimer != null) clearTimeout(fallbackTimer);
    document.title = previousTitle;
    if (activePrintFrame === frame) activePrintFrame = null;
    frame.remove();
  };
  frame.onload = () => {
    const win = frame.contentWindow;
    if (!win) return cleanup();
    document.title = pdfTitle;
    win.addEventListener('afterprint', cleanup, { once: true });
    window.addEventListener('afterprint', cleanup, { once: true });
    fallbackTimer = setTimeout(cleanup, 60000);
    setTimeout(() => {
      if (cleaned) return;
      try {
        win.focus();
        win.print();
      } catch {
        cleanup();
        notify('瀏覽器無法開啟 PDF 列印視窗，請改用 HTML 下載後再列印為 PDF。');
      }
    }, 50);
  };
  frame.srcdoc = html;
  document.body.append(frame);
}

function reportButtons(label, headers, getRows, name = label) {
  return ['CSV', 'HTML', 'PDF'].map(format => button('下載' + label + '（' + format + '）', () => {
    const rows = getRows();
    if (!rows.length) return notify('目前沒有可下載的資料。');
    if (format === 'CSV') download(name + '.csv', [headers, ...rows]);
    else if (format === 'HTML') saveReport(name, tableReport(name, headers, rows));
    else saveReportPdf(name, tableReport(name, headers, rows));
  }, 'compact-button ghost'));
}

async function downloadReport(format = 'html') {
  try {
    const results = await api('results', adminKey);
    if (!results.resultsUnlocked) return notify('請先解鎖結果。');
    if (!results.applicants.length) return notify('目前沒有應試資料。');
    const html = resultsReport(results, currentScoreExclusions());
    if (format === 'pdf') saveReportPdf('試唱結果報表', html);
    else saveReport('試唱結果報表', html);
  } catch (error) { notify(error.message); }
}

function completionSettings(message, eventId, requirePassword = true) {
  const input = element('textarea', { required: true, rows: 4, maxLength: 1000, value: message });
  const password = requirePassword ? element('input', { type: 'password', required: true, autocomplete: 'off' }) : null;
  return panel(element('h2', {}, '面試結束訊息'),
    element('p', { className: 'muted' }, '儲存後，本場所有已標記面試結束的考生都會看到最新訊息。'),
    formWith(async () => {
      const payload = { message: input.value };
      if (requirePassword) payload.password = password.value;
      const saved = await api('completion-message', adminKey, payload, eventId);
      input.value = saved.message;
      if (password) password.value = '';
      notify('面試結束訊息已儲存');
    }, label('統一訊息', input), requirePassword ? label('團長密碼', password) : null, submit('儲存訊息')));
}

function showResults({ completionMessage, judges, applicants, queues, judgeCount, interviewCount = 0,
  resultsUnlocked, admissions, admissionSecondVoices, questionnaireFields, passwordRequirements = {} }, events, timerSection) {
  applicants = applicants.map(person => ({ ...person, reviews: person.reviews ?? [] }));
  const auditionJudges = judges.filter(judge => judge.stage === 'audition');
  const registeredCount = auditionJudges.length;
  const isComplete = person => registeredCount > 0 && person.reviews.length === registeredCount;
  const exclusions = currentScoreExclusions();
  const completed = applicants.filter(isComplete).length;
  const order = element('select', {},
    option('total', '綜合分數'), config.items.map((item, i) => option(i, item)), option('id', '報名編號'));
  const filter = element('select', {}, option('all', '全部'), option('complete', '已評齊'), option('incomplete', '尚未評齊'));
  const dropLowest = element('input', { type: 'checkbox', checked: exclusions.lowest });
  const dropHighest = element('input', { type: 'checkbox', checked: exclusions.highest });
  const excludedInputs = auditionJudges.map(judge => ({
    judge, input: element('input', { type: 'checkbox', checked: exclusions.judges.has(judge.id) }),
  }));
  const exclusionLabel = (text, input) => element('label', { className: 'confirmation' }, input, text);
  const exclusionControls = element('details', {},
    element('summary', {}, '剔除評分'),
    element('p', { className: 'muted' }, '先排除勾選的考官，再依每位應試者的單份總分剔除最高或最低各一份。同分依考官編號排序，最低取編號較小者，最高取較大者。若剔除最高或最低會使評分歸零，則保留剩餘評分。'),
    element('div', { className: 'row metrics' },
      exclusionLabel('剔除最高分', dropHighest), exclusionLabel('剔除最低分', dropLowest)),
    element('div', { className: 'row metrics' },
      excludedInputs.map(({ judge, input }) => exclusionLabel('排除 ' + judgeLabel(judge), input))));
  const chart = element('div', { ariaLive: 'polite' });
  const chartTitle = element('h3', {});
  const chartScale = element('small', { className: 'right' });
  const rating = (person, key) => key === 'total' ? person.total : person.means?.[Number(key)] ?? null;
  const headers = ['名次', '稱呼', '報名編號', ...config.items, '綜合分數', 'Golden', ...config.voices, '已評考官', '計分份數'];
  const table = selectableTable('scores', headers, [], 'score-table', '沒有符合條件的評分資料。');
  let exportRows = [];
  function renderTable() {
    const key = order.value;
    const chartKey = key === 'id' ? 'total' : key;
    const { judges: excludedJudges, lowest, highest } = currentScoreExclusions();
    const people = applicants.map(person => scoresForResults(person, excludedJudges, lowest, highest))
      .sort((a, b) => key === 'id' ? a.id - b.id :
        (rating(b, key) ?? -1) - (rating(a, key) ?? -1) || a.id - b.id);
    let rank = 0;
    let eligible = 0;
    let preceding = null;
    exportRows = [];
    const chartScores = [];
    for (const person of people) {
      const complete = isComplete(person);
      const score = rating(person, key);
      let place = '—';
      if (key !== 'id' && Number.isFinite(score)) {
        eligible++;
        if (score !== preceding) rank = eligible;
        preceding = score;
        place = rank;
      }
      if (filter.value === 'complete' && !complete || filter.value === 'incomplete' && complete) continue;
      const chartScore = rating(person, chartKey);
      if (Number.isFinite(chartScore)) chartScores.push({ person, score: chartScore });
      const voiceVotes = new Map();
      for (const { notes } of person.reviews) {
        for (const voice of new Set(notes.slice(2, 4).map(voiceKey))) {
          voiceVotes.set(voice, (voiceVotes.get(voice) ?? 0) + 1);
        }
      }
      exportRows.push([place, person.name, number(person.id),
        ...config.items.map((_, i) => person.means?.[i]?.toFixed(2) ?? '—'),
        person.total?.toFixed(2) ?? '—', person.goldenCount,
        ...config.voices.map(voice => voiceVotes.get(voiceKey(voice)) ?? 0),
        person.reviews.length + ' / ' + registeredCount, person.countedReviews]);
    }
    const linkedRows = exportRows.map(([rank, name, id, ...scores]) =>
      [rank, questionnaireLink(Number(id), name), id, ...scores]);
    table.setRows(linkedRows);
    if (resultsUnlocked) {
      const maxScore = chartKey === 'total' ? config.max * config.items.length : config.max;
      chartTitle.textContent = chartKey === 'total' ? '總分比較' : config.items[Number(chartKey)] + '比較';
      chartScale.textContent = '滿分 ' + maxScore;
      drawScoreChart(chart, chartScores, maxScore, registeredCount);
    }
  }
  order.onchange = filter.onchange = renderTable;
  exclusionControls.onchange = () => {
    const exclusions = {
      judges: excludedInputs.filter(({ input }) => input.checked).map(({ judge }) => judge.id),
      lowest: dropLowest.checked,
      highest: dropHighest.checked,
    };
    try { sessionStorage.setItem('choir-score-exclusions:' + config.event.id, JSON.stringify(exclusions)); } catch {}
    renderTable();
  };
  renderTable();

  const file = element('input', { type: 'file', accept: '.csv,text/csv', required: true });
  const eventId = config.event.id;
  const requireImportPassword = passwordRequirements.import !== false;
  const importPassword = requireImportPassword
    ? element('input', { type: 'password', required: true, autocomplete: 'current-password' })
    : null;
  const preview = element('div', { className: 'stack', hidden: true });
  const applyImport = submit('套用匯入');
  const previewButton = submit('預覽名單');
  let pendingImport;
  function clearPreview() {
    pendingImport = null;
    preview.replaceChildren();
    preview.hidden = true;
    applyImport.hidden = true;
    previewButton.hidden = false;
  }
  file.onchange = clearPreview;
  if (importPassword) importPassword.oninput = clearPreview;
  clearPreview();
  const importer = element('details', {},
    element('summary', {}, '匯入 Google 表單回覆'),
    element('p', { className: 'muted' }, '上傳 UTF-8 CSV，確認預覽後再套用。2027 報名表會依時間戳記與電子郵件配對，也可使用已有的受試編號。'),
    formWith(async () => {
      if (pendingImport) {
        const payload = { ...pendingImport };
        if (requireImportPassword) payload.password = importPassword.value;
        applyImport.disabled = true;
        try {
          const { count } = await api('import', adminKey, payload, eventId);
          await show();
          notify('已匯入 ' + count + ' 位應試者');
        } catch (error) {
          clearPreview();
          throw error;
        } finally {
          applyImport.disabled = false;
        }
        return;
      }
      const selected = file.files[0];
      const password = requireImportPassword ? importPassword.value : '';
      if (selected.size > 4_000_000) throw new Error('請上傳小於 4 MB 的 CSV。');
      const csv = await selected.text();
      const previewPayload = { csv, preview: true };
      if (requireImportPassword) previewPayload.password = password;
      const { entries, fingerprint, incompleteLogins = [], duplicateLogins = [] } = await api('import', adminKey, previewPayload, eventId);
      if (file.files[0] !== selected || (requireImportPassword && importPassword.value !== password)) return;
      pendingImport = { csv, fingerprint };
      const actions = { new: '新增', updated: '更新', unchanged: '無變更' };
      const summary = Object.entries(actions).map(([key, title]) =>
        title + ' ' + entries.filter(entry => entry.action === key).length + ' 筆').join('、');
      const loginWarning = incompleteLogins.length ? element('p', { className: 'muted', role: 'status' },
        '提醒：有 ' + incompleteLogins.length + ' 筆缺少有效的電子郵件或手機號碼（編號 ' +
        incompleteLogins.slice(0, 10).map(number).join('、') + (incompleteLogins.length > 10 ? ' 等' : '') +
        '），面試者將無法自行登入，需由工作人員協助報到。') : null;
      const duplicateWarning = duplicateLogins.length ? element('div', { className: 'muted' },
        element('p', { role: 'status' }, '以下各組受試者使用相同的信箱和手機，將無法自行登入。'),
        element('ul', {}, duplicateLogins.map(group =>
          element('li', {}, '受試編號 ' + group.map(number).join('、'))))) : null;
      preview.replaceChildren(...[element('p', { role: 'status' }, summary), loginWarning, duplicateWarning,
        dataTable(['受試編號', '姓名', '處理方式'], entries.map(entry =>
          [number(entry.id), entry.name, actions[entry.action]]))].filter(Boolean));
      preview.hidden = false;
      applyImport.hidden = false;
      previewButton.hidden = true;
    }, label('CSV 檔案', file), requireImportPassword ? label('團長密碼', importPassword) : null, preview, previewButton, applyImport));


  const { detail, downloadAll } = resultsUnlocked ? judgeReviewDetails(auditionJudges, applicants) : {};
  const requireJudgeNamePassword = passwordRequirements.judge_name !== false;
  const requireJudgeRemovePassword = passwordRequirements.judge_remove !== false;
  const devices = element('details', { open: true }, element('summary', {}, '考官裝置與管理'),
    element('p', { className: 'muted' }, '可修改考官姓名、釋放裝置（保留既有紀錄）或移除考官（一併永久刪除該考官的所有成績、Golden 與紀錄）。'),
    judges.length ? judges.map(judge => {
      const actionBox = element('div', { hidden: true });
      function openRename() {
        const nameInput = element('input', { value: judge.name, required: true, maxLength: 40, autocomplete: 'off' });
        const pwInput = requireJudgeNamePassword
          ? element('input', { type: 'password', required: true, autocomplete: 'off', placeholder: '請輸入團長密碼' })
          : null;
        actionBox.replaceChildren(formWith(async () => {
          const payload = { stage: judge.stage, id: judge.id, name: nameInput.value.trim() };
          if (requireJudgeNamePassword) payload.password = pwInput.value;
          const saved = await api('judge-name', adminKey, payload);
          await show();
          notify('已更新考官姓名為「' + saved.name + '」');
        }, label('新姓名', nameInput),
        requireJudgeNamePassword ? label('團長密碼', pwInput) : null,
        element('div', { className: 'row' },
          submit('儲存姓名'),
          button('取消', () => { actionBox.hidden = true; actionBox.replaceChildren(); }, 'ghost'))));
        actionBox.hidden = false;
        nameInput.focus();
      }
      function openRemove() {
        const pwInput = requireJudgeRemovePassword
          ? element('input', { type: 'password', required: true, autocomplete: 'off', placeholder: '請輸入團長密碼' })
          : null;
        actionBox.replaceChildren(formWith(async () => {
          if (!confirm('確定要移除 ' + judgeLabel(judge) + ' 嗎？這會一併永久刪除該考官的所有成績、Golden 票與面談／評分紀錄，無法復原。')) return;
          const payload = { stage: judge.stage, id: judge.id };
          if (requireJudgeRemovePassword) payload.password = pwInput.value;
          await api('judge-remove', adminKey, payload);
          await show();
          notify('已移除 ' + judgeLabel(judge) + ' 及其成績紀錄');
        }, element('p', { className: 'muted' }, '移除後會永久刪除 ' + judgeLabel(judge) + ' 的所有成績、Golden 票與紀錄。'),
        requireJudgeRemovePassword ? label('團長密碼', pwInput) : null,
        element('div', { className: 'row' },
          submit('確認移除'),
          button('取消', () => { actionBox.hidden = true; actionBox.replaceChildren(); }, 'ghost'))));
        actionBox.hidden = false;
        (pwInput ?? actionBox.querySelector('button')).focus();
      }
      return element('div', { className: 'stack' },
        element('div', { className: 'device-row' },
          element('span', {}, judgeLabel(judge)),
          element('div', { className: 'row' },
            button('修改姓名', openRename, 'compact-button ghost'),
            judge.released ? element('span', { className: 'badge badge-neutral' }, '可重新登記') : button('釋放裝置', async () => {
              if (!confirm('要釋放 ' + judge.name + ' 的裝置嗎？')) return;
              try { await api('release', adminKey, { stage: judge.stage, id: judge.id }); await show(); }
              catch (error) { notify(error.message); }
            }, 'compact-button'),
            button('移除考官', openRemove, 'compact-button ghost'))),
        actionBox);
    }) : element('p', { className: 'muted' }, '目前尚未有考官登記。'));

  const scorePanel = panel(element('h2', {}, '評分總表'),
    element('details', { className: 'help-disclosure' },
      element('summary', {}, '計分規則說明'),
      element('p', { className: 'muted' }, '各項取納入計分的評分平均，綜合分數為各項平均相加。有計分即可排名，同分並列。評齊進度以已登記考官為準，Golden 與聲部票數按原始紀錄計算，每個聲部順位各計一票。')),
    element('div', { className: 'range metrics' }, label('排序', order), label('評分進度', filter)),
    exclusionControls,
    table.controls, table.content, element('div', { className: 'row metrics' },
      button('下載全場試唱報表（HTML）', () => downloadReport('html')),
      button('下載全場試唱報表（PDF）', () => downloadReport('pdf'), 'ghost'),
      ...reportButtons('目前總表', headers, () => exportRows, '招生評分總表'),
      ...(downloadAll ?? [])),
    element('details', { className: 'score-chart-disclosure' }, element('summary', {}, '查看分數比較圖'),
      element('section', { className: 'total-chart', ariaLabel: '分數比較' },
        element('div', { className: 'row' }, chartTitle, chartScale), chart)));
  const reviewLog = resultsUnlocked ? reviewLogPanel(eventId) : null;
  const queueControl = queueControls(queues);
  const staffSharing = shareLinkPanel('/home', '工作人員與考官', 'staff-qr.png');
  const applicantSharing = shareLinkPanel('/applicant/', '面試者', 'applicant-qr.png');
  const requireUnlockPassword = passwordRequirements.results_unlock !== false;
  const sections = adminSections([
    ['results', '評分總表', ...(resultsUnlocked ? [scorePanel, detail]
      : [resultsUnlockPanel('評分總表', requireUnlockPassword
        ? '本場測試結束後，輸入團長密碼即可查閱排名、明細及下載。'
        : '本場測試結束後，確認即可查閱排名、明細及下載。', requireUnlockPassword)])],
    ['admissions', '錄取結果', resultsUnlocked ? admissionsPanel(applicants, admissions, admissionSecondVoices) :
      resultsUnlockPanel('錄取結果', requireUnlockPassword
        ? '輸入團長密碼解鎖後，即可編輯與下載最終錄取名單。'
        : '解鎖後即可編輯與下載最終錄取名單。', requireUnlockPassword)],
    ['review-log', '評分紀錄', reviewLog ? reviewLog.section :
      resultsUnlockPanel('評分紀錄', requireUnlockPassword
        ? '本場測試結束後，輸入團長密碼即可查閱歷次送出的評分。'
        : '本場測試結束後，確認即可查閱歷次送出的評分。', requireUnlockPassword)],
    ['queue', '現場叫號', queueControl.section, timerSection],
    ['roster', '應試名單', applicantRosterPanel(applicants, () => {
      renderTable();
    }),
      completionSettings(completionMessage, events.activeEvent, passwordRequirements.completion_message !== false),
      panel(importer), questionnaireSettings(questionnaireFields)],
    ['judges', '考官管理',
      judgeSlotControls('audition', judgeCount), judgeSlotControls('interview', interviewCount),
      panel(devices)],
    ['events', '場次管理', ...eventManagement(events, passwordRequirements)],
    ['share-staff', '工作人員連結', staffSharing.section],
    ['share-applicant', '面試者連結', applicantSharing.section],
  ], section => {
    if (section === 'review-log' && reviewLog) queueMicrotask(reviewLog.open);
    if (section === 'queue') queueMicrotask(queueControl.refresh);
    if (section === 'share-staff') queueMicrotask(staffSharing.load);
    if (section === 'share-applicant') queueMicrotask(applicantSharing.load);
  });
  app.replaceChildren(
    element('div', { className: 'page-heading' },
      config.demo ? element('span', { className: 'demo-pill', textContent: '展示模式 · 虛構資料' }) : null,
      element('div', { className: 'heading-row' },
        element('h1', { textContent: '招生管理' }),
        element('div', { className: 'row' },
          button('重新整理', () => show(), 'compact-button ghost'),
          resultsUnlocked ? button('鎖定結果', async () => {
            if (!confirm('要為本場所有工作人員重新鎖定評分總表、錄取結果與評分紀錄嗎？')) return;
            try {
              await api('results-lock', adminKey, {}, events.activeEvent);
              await show();
              notify('已鎖定本場的評分總表、錄取結果與評分紀錄');
            } catch (error) {
              notify(error.message);
            }
          }, 'compact-button') : null)),
      element('p', { className: 'page-subtitle',
        textContent: [config.event?.name, resultsUnlocked
          ? '已評齊 ' + completed + ' / ' + applicants.length + ' 位應試者'
          : '共 ' + applicants.length + ' 位應試者'].filter(Boolean).join(' · ') })),
    sections);
}

if (workspace === 'admin') window.addEventListener('hashchange', () => { if (access) show(); });

sessionStorage.removeItem('choir-staff-password');
const savedJudgePassword = judgeStage ? sessionStorage.getItem(passwordStorageKey) : null;
const savedAdminSession = workspace === 'admin' ? sessionStorage.getItem(adminSessionKey) : null;
if (workspace === 'admin') sessionStorage.removeItem(passwordStorageKey);
if (workspace === 'judge' && judgeStage) {
  const title = judgeStages[judgeStage] + '考官';
  document.title = title + ' · G 大調合唱團';
  document.querySelector('.staff-area-label').textContent = title + '專區';
}
if (savedAdminSession) {
  adminKey = savedAdminSession;
  access = true;
  staffNav.hidden = false;
  show();
} else if (savedJudgePassword) enterStaff(savedJudgePassword).catch(clearStaffSession);
else showStaffLogin();

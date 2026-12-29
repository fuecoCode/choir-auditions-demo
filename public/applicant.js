const sessionKey = 'choir-applicant-session';
const status = document.querySelector('#applicant-status');
const form = document.querySelector('#applicant-form');

function currentToken() {
  try { return sessionStorage.getItem(sessionKey) || ''; } catch { return ''; }
}

function forgetSession() {
  try { sessionStorage.removeItem(sessionKey); } catch {}
}

function setupSupplement(applicant, token, login) {
  const editor = document.querySelector('#applicant-supplement');
  const input = editor.querySelector('#supplement-content');
  const feedback = editor.querySelector('#supplement-status');
  const save = editor.querySelector('button');
  const counter = editor.querySelector('#supplement-count');
  let previous = applicant.supplement ?? '';
  input.value = previous;
  function updateSave() {
    const changed = input.value.trim() !== previous;
    counter.textContent = input.value.length.toLocaleString('zh-TW') + ' / ' + input.maxLength.toLocaleString('zh-TW');
    save.disabled = input.readOnly || !changed || input.value.length > input.maxLength;
  }
  input.oninput = () => {
    feedback.textContent = '';
    updateSave();
  };
  updateSave();
  editor.onsubmit = async event => {
    event.preventDefault();
    updateSave();
    if (save.disabled) return;
    save.disabled = input.readOnly = true;
    feedback.textContent = '儲存中…';
    try {
      const response = await fetch('/api/applicant-supplement', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplement: input.value, previous }), cache: 'no-store',
      });
      if (response.status === 401) {
        forgetSession();
        location.replace(login);
        return;
      }
      const result = await response.json();
      if (!response.ok) {
        feedback.textContent = result.error ?? '暫時無法儲存，請重試。';
        return;
      }
      previous = result.supplement;
      input.value = previous;
      feedback.textContent = previous ? '已儲存補充說明。' : '已清除補充說明。';
    } catch {
      feedback.textContent = '暫時無法儲存，請重試。';
    } finally {
      input.readOnly = false;
      updateSave();
    }
  };
  return supplementSection(editor);
}

function initLogin() {
  const email = document.querySelector('#applicant-email');
  const phone = document.querySelector('#applicant-phone');
  const submit = form.querySelector('button[type="submit"]');
  const destination = document.querySelector('#applicant-questionnaire-link').href;
  try { localStorage.removeItem('choir-applicant-inputs'); } catch {}

  if (currentToken()) {
    location.replace(destination);
    return;
  }

  form.onsubmit = async event => {
    event.preventDefault();
    status.classList.remove('is-error');
    status.textContent = '登入中…';
    submit.disabled = true;
    try {
      const response = await fetch('/api/applicant', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.value, phone: phone.value }), cache: 'no-store',
      });
      if (response.status === 401) {
        const result = await response.json().catch(() => null);
        status.classList.add('is-error');
        status.textContent = result?.error ?? '找不到符合的報名資料，請輸入報名時填寫的電子郵件和手機號碼。';
        return;
      }
      if (response.status === 429) {
        status.classList.add('is-error');
        status.textContent = '驗證次數過多，請稍等一分鐘再試。';
        return;
      }
      if (!response.ok) throw new Error();
      const { token } = await response.json();
      sessionStorage.setItem(sessionKey, token);
      location.replace(destination);
    } catch {
      status.classList.add('is-error');
      status.textContent = '暫時無法登入，請確認瀏覽器允許此網站儲存資料後再試。';
    } finally {
      submit.disabled = false;
    }
  };
}

async function initQuestionnaire() {
  const login = document.querySelector('#applicant-login-link').href;
  const token = currentToken();
  if (!token) {
    location.replace(login);
    return;
  }
  try {
    const response = await fetch('/api/applicant', {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
    });
    if (response.status === 401) {
      forgetSession();
      location.replace(login);
      return;
    }
    if (!response.ok) throw new Error();
    const applicant = await response.json();
    document.querySelector('#applicant-name').textContent = applicant.name;
    const event = document.querySelector('#applicant-event');
    event.textContent = applicant.event?.name ?? '';
    event.hidden = !event.textContent;
    const checkIn = document.querySelector('#applicant-check-in');
    const checkInStatus = document.querySelector('#applicant-check-in-status');
    const guide = document.querySelector('#applicant-check-in-guide');
    const callStatus = document.querySelector('#applicant-call-status');
    const progressList = document.querySelector('#applicant-progress');
    const progressSummary = document.querySelector('#applicant-progress-summary');
    const ticketDesc = document.querySelector('#progress-ticket-desc');
    const progressSteps = progressList ? [...progressList.querySelectorAll('.progress-step')] : [];
    const progressStateLabels = {
      checkIn: { done: '已完成', current: '請按上方報到', cancelled: '已取消' },
      ticket: { done: '已完成', cancelled: '已取消' },
      interview: { done: '已完成', active: '輪到您了', current: '等待叫號' },
      audition: { done: '已完成', active: '輪到您了', current: '等待叫號' },
      finished: { done: '可以離開' },
    };
    const titles = { interview: '面試', audition: '試唱' };
    let refreshing = false;
    let checkInRevision = 0;
    function showCompletion(message) {
      const text = document.querySelector('#completion-message');
      if (text.textContent !== (message ?? '')) text.textContent = message ?? '';
      document.querySelector('#completion-panel').hidden = !message;
    }
    function showProgress(progress, queueNumber, cancelled) {
      if (!progressList || !progress) return;
      const ticketText = queueNumber != null ? String(queueNumber).padStart(2, '0') + ' 號' : '';
      if (ticketDesc && ticketDesc.textContent !== ticketText) ticketDesc.textContent = ticketText;
      progressSteps.forEach((step, index) => {
        const key = step.dataset.step;
        const state = progress[key] ?? 'upcoming';
        step.classList.toggle('is-done', state === 'done');
        step.classList.toggle('is-active', state === 'active');
        step.classList.toggle('is-current', state === 'current');
        step.classList.toggle('is-upcoming', state === 'upcoming');
        step.classList.toggle('is-cancelled', state === 'cancelled');
        if (state === 'active' || state === 'current') step.setAttribute('aria-current', 'step');
        else step.removeAttribute('aria-current');
        const node = step.querySelector('.progress-node');
        const symbol = state === 'done' ? '✓' : String(index + 1);
        if (node && node.textContent !== symbol) node.textContent = symbol;
        const badge = step.querySelector('.progress-state');
        const label = progressStateLabels[key]?.[state] ?? '';
        if (badge && badge.textContent !== label) badge.textContent = label;
      });
      if (progressSummary) {
        const summary = cancelled ? '已取消面試'
          : progress.finished === 'done' ? '已完成全部流程'
          : progress.audition === 'active' ? '試唱中'
          : progress.interview === 'active' ? '面試中'
          : queueNumber == null ? '等待報到'
          : progress.audition === 'done' && progress.interview === 'done' ? ''
          : progress.audition === 'current' ? '等待試唱'
          : '等待面試';
        if (progressSummary.textContent !== summary) progressSummary.textContent = summary;
        progressSummary.classList.toggle('is-done', !cancelled && progress.finished === 'done');
        progressSummary.classList.toggle('is-active', !cancelled && (progress.interview === 'active' || progress.audition === 'active'));
        progressSummary.classList.toggle('is-cancelled', Boolean(cancelled));
      }
    }
    function showCheckIn(queueNumber, cancelled) {
      checkIn.hidden = guide.hidden = cancelled || queueNumber != null;
      if (cancelled || queueNumber == null) showCall('');
      checkInStatus.classList.toggle('is-cancelled', Boolean(cancelled));
      checkInStatus.classList.toggle('is-pending', !cancelled && queueNumber == null);
      const message = cancelled ? '已取消面試。' : queueNumber == null ? '尚未報到' :
        '報到完成，您的號碼是 ' + String(queueNumber).padStart(2, '0') + ' 號。';
      if (checkInStatus.textContent !== message) checkInStatus.textContent = message;
    }
    function showCall(message) {
      if (callStatus.textContent !== message) callStatus.textContent = message;
    }
    async function refreshCall() {
      if (refreshing || document.hidden || currentToken() !== token) return;
      refreshing = true;
      const revision = checkInRevision;
      const controller = new AbortController();
      const { signal } = controller;
      const timeout = setTimeout(() => controller.abort(), 4500);
      try {
        const [session, queue] = await Promise.all([
          fetch('/api/applicant-session', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal }),
          fetch('/api/queue', { cache: 'no-store', signal }),
        ]);
        if (currentToken() !== token) return;
        if (session.status === 401) {
          forgetSession();
          location.replace(login);
          return;
        }
        if (!session.ok || !queue.ok) throw new Error();
        const [{ queueNumber, cancelled, event, completionMessage, progress }, snapshot] = await Promise.all([session.json(), queue.json()]);
        if (currentToken() !== token || checkIn.disabled || checkInRevision !== revision) return;
        showCheckIn(queueNumber, cancelled);
        showCompletion(completionMessage);
        showProgress(progress, queueNumber, cancelled);
        const called = completionMessage || cancelled || queueNumber == null || event?.id !== snapshot.event?.id ? [] :
          Object.keys(titles).filter(stage => snapshot[stage]?.current === queueNumber).map(stage => titles[stage]);
        showCall(called.length ? '輪到您了，請前往' + called.join('、') + '區。' : '');
      } catch {
        showCall('');
      } finally {
        clearTimeout(timeout);
        refreshing = false;
      }
    }
    showCompletion(applicant.completionMessage);
    showCheckIn(applicant.queueNumber, applicant.cancelled);
    showProgress(applicant.progress, applicant.queueNumber, applicant.cancelled);
    checkIn.onclick = async () => {
      checkInRevision++;
      checkIn.disabled = true;
      checkInStatus.textContent = '報到中…';
      try {
        const result = await fetch('/api/applicant-check-in', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: '{}', cache: 'no-store',
        });
        if (result.status === 401) {
          forgetSession();
          location.replace(login);
          return;
        }
        if (!result.ok) throw new Error();
        const { queueNumber, cancelled } = await result.json();
        if (!cancelled && (!Number.isInteger(queueNumber) || queueNumber < 1)) throw new Error();
        showCheckIn(queueNumber, cancelled);
        if (!cancelled) {
          showProgress({
            checkIn: 'done', ticket: 'done', interview: 'current', audition: 'upcoming', finished: 'upcoming',
          }, queueNumber, false);
        }
      } catch {
        checkInStatus.textContent = '暫時無法報到，請重試。';
      } finally {
        checkIn.disabled = false;
        if (checkIn.hidden) void refreshCall();
      }
    };
    const photo = document.querySelector('#applicant-photo');
    photo.replaceChildren(photoSection(applicant, 'applicant-photo', token, { readOnly: true }));
    const answers = document.querySelector('#applicant-answers');
    const openIndex = applicant.queueNumber == null && !applicant.cancelled ? 0 : null;
    answers.replaceChildren(renderQuestionnaire(applicant.answers, setupSupplement(applicant, token, login),
      { openIndex }));
    document.querySelector('#applicant-details').hidden = false;
    status.textContent = '';
    void refreshCall();
    const poll = setInterval(refreshCall, 5000);
    document.addEventListener('visibilitychange', refreshCall);
    document.querySelector('#applicant-close').onclick = async () => {
      clearInterval(poll);
      document.removeEventListener('visibilitychange', refreshCall);
      forgetSession();
      document.querySelector('#applicant-details').hidden = true;
      answers.replaceChildren();
      photo.replaceChildren();
      status.textContent = '登出中…';
      try {
        await fetch('/api/applicant-logout', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: '{}', cache: 'no-store', keepalive: true,
        });
      } catch {}
      location.replace(login);
    };
  } catch {
    status.textContent = '暫時無法載入問卷，請重新整理再試。';
  }
}

if (form) initLogin();
else initQuestionnaire();
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

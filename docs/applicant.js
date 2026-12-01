const storageKey = 'choir-applicant-inputs';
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
  let previous = applicant.supplement ?? '';
  input.value = previous;
  editor.onsubmit = async event => {
    event.preventDefault();
    save.disabled = input.readOnly = true;
    feedback.textContent = '儲存中…';
    try {
      const response = await demoFetch('/api/applicant-supplement', {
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
      save.disabled = input.readOnly = false;
    }
  };
  return supplementSection(editor);
}

function initLogin() {
  const nameInput = document.querySelector('#applicant-input-name');
  const phoneInput = document.querySelector('#applicant-phone');
  const submit = form.querySelector('button[type="submit"]');
  const clear = document.querySelector('#applicant-clear');
  const destination = document.querySelector('#applicant-questionnaire-link').href;

  if (currentToken()) {
    location.replace(destination);
    return;
  }

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (typeof saved?.name === 'string') nameInput.value = saved.name;
    if (typeof saved?.phone === 'string') phoneInput.value = saved.phone;
  } catch {}

  function rememberInputs() {
    try {
      const name = nameInput.value;
      const phone = phoneInput.value;
      if (name || phone) localStorage.setItem(storageKey, JSON.stringify({ name, phone }));
      else localStorage.removeItem(storageKey);
    } catch {}
  }

  form.addEventListener('input', rememberInputs);
  clear.onclick = () => {
    form.reset();
    rememberInputs();
    status.textContent = '';
    nameInput.focus();
  };

  form.onsubmit = async event => {
    event.preventDefault();
    rememberInputs();
    status.textContent = '登入中…';
    submit.disabled = clear.disabled = true;
    try {
      const response = await demoFetch('/api/applicant', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: nameInput.value, phone: phoneInput.value }), cache: 'no-store',
      });
      if (response.status === 401) {
        status.textContent = '姓名或手機號碼不符。請使用報名時填寫的資料。';
        return;
      }
      if (response.status === 429) {
        status.textContent = '驗證次數過多，請稍等一分鐘再試。';
        return;
      }
      if (!response.ok) throw new Error();
      const { token } = await response.json();
      sessionStorage.setItem(sessionKey, token);
      location.replace(destination);
    } catch {
      status.textContent = '暫時無法登入，請確認瀏覽器允許此網站儲存資料後再試。';
    } finally {
      submit.disabled = clear.disabled = false;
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
    const response = await demoFetch('/api/applicant', {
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
    function showCheckIn(queueNumber, cancelled) {
      checkIn.hidden = cancelled || queueNumber != null;
      checkInStatus.textContent = cancelled ? '已取消面試。' : queueNumber == null ? '尚未報到' :
        '已報到，您的叫號號碼是 ' + String(queueNumber).padStart(2, '0') + ' 號。';
    }
    showCheckIn(applicant.queueNumber, applicant.cancelled);
    checkIn.onclick = async () => {
      checkIn.disabled = true;
      checkInStatus.textContent = '報到中…';
      try {
        const result = await demoFetch('/api/applicant-check-in', {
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
      } catch {
        checkInStatus.textContent = '暫時無法報到，請重試。';
      } finally {
        checkIn.disabled = false;
      }
    };
    const photo = document.querySelector('#applicant-photo');
    photo.replaceChildren(photoSection(applicant, 'applicant-photo', token));
    const answers = document.querySelector('#applicant-answers');
    answers.replaceChildren(renderQuestionnaire(applicant.answers, setupSupplement(applicant, token, login)));
    document.querySelector('#applicant-details').hidden = false;
    status.textContent = '';
    document.querySelector('#applicant-close').onclick = async () => {
      forgetSession();
      document.querySelector('#applicant-details').hidden = true;
      answers.replaceChildren();
      photo.replaceChildren();
      status.textContent = '登出中…';
      try {
        await demoFetch('/api/applicant-logout', {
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

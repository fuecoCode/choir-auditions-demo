const form = document.querySelector('#applicant-form');
const numberInput = document.querySelector('#applicant-number');
const nameInput = document.querySelector('#applicant-input-name');
const status = document.querySelector('#applicant-status');
const details = document.querySelector('#applicant-details');
const heading = document.querySelector('#applicant-name');
const answers = document.querySelector('#applicant-answers');
const submit = form.querySelector('button[type="submit"]');
const clear = document.querySelector('#applicant-clear');
const storageKey = 'choir-applicant-inputs';
const sessionKey = 'choir-applicant-session';
let sessionToken = '';

try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (typeof saved?.id === 'string') numberInput.value = saved.id;
  if (typeof saved?.name === 'string') nameInput.value = saved.name;
} catch {
  // The form remains usable if the browser blocks storage.
}

function rememberInputs() {
  try {
    const { value: id } = numberInput;
    const { value: name } = nameInput;
    if (id || name) localStorage.setItem(storageKey, JSON.stringify({ id, name }));
    else localStorage.removeItem(storageKey);
  } catch {
    // Storage is optional for submitting the form.
  }
}

form.addEventListener('input', rememberInputs);
clear.onclick = () => {
  form.reset();
  rememberInputs();
  try { localStorage.removeItem('choir-queue-number'); } catch {}
  status.textContent = '';
  numberInput.focus();
};

function clearAnswers() {
  details.hidden = true;
  heading.textContent = '';
  answers.replaceChildren();
}

function showAnswers(applicant) {
  heading.textContent = String(applicant.id).padStart(2, '0') + ' · ' + applicant.name;
  for (const [question, answer] of applicant.answers) {
    const title = document.createElement('dt');
    title.textContent = question;
    const value = document.createElement('dd');
    value.textContent = answer || '—';
    answers.append(title, value);
  }
  form.hidden = true;
  details.hidden = false;
  status.textContent = applicant.answers.length ? '' : '目前沒有可查閱的問卷欄位。';
}

form.onsubmit = async event => {
  event.preventDefault();
  rememberInputs();
  clearAnswers();
  status.textContent = '載入中…';
  submit.disabled = clear.disabled = true;
  try {
    const response = await demoFetch('/api/applicant', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: numberInput.value, name: nameInput.value }), cache: 'no-store',
    });
    if (response.status === 401) {
      status.textContent = '序號或姓名不符。請使用報名時填寫的姓名或暱稱。';
      return;
    }
    if (response.status === 429) {
      status.textContent = '驗證次數過多，請稍等一分鐘再試。';
      return;
    }
    if (!response.ok) throw new Error();
    const applicant = await response.json();
    sessionToken = applicant.token;
    try { sessionStorage.setItem(sessionKey, sessionToken); } catch {}
    try { localStorage.setItem('choir-queue-number', String(applicant.id)); } catch {}
    showAnswers(applicant);
  } catch {
    status.textContent = '暫時無法載入問卷，請稍後再試。';
  } finally {
    submit.disabled = clear.disabled = false;
  }
};

document.querySelector('#applicant-close').onclick = () => {
  const token = sessionToken;
  sessionToken = '';
  try { sessionStorage.removeItem(sessionKey); } catch {}
  clearAnswers();
  status.textContent = '';
  form.hidden = false;
  numberInput.focus();
  if (token) {
    demoFetch('/api/applicant-logout', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: '{}', cache: 'no-store',
    }).catch(() => {});
  }
};

async function restoreSession() {
  try { sessionToken = sessionStorage.getItem(sessionKey) || ''; } catch {}
  if (!sessionToken) return;
  submit.disabled = clear.disabled = true;
  status.textContent = '正在恢復登入…';
  try {
    const response = await demoFetch('/api/applicant', {
      headers: { Authorization: 'Bearer ' + sessionToken }, cache: 'no-store',
    });
    if (response.status === 401) {
      sessionToken = '';
      try { sessionStorage.removeItem(sessionKey); } catch {}
      status.textContent = '登入已到期，請重新登入。';
      return;
    }
    if (!response.ok) throw new Error();
    showAnswers(await response.json());
  } catch {
    status.textContent = '暫時無法恢復登入，可重新登入。';
  } finally {
    submit.disabled = clear.disabled = false;
  }
}

restoreSession();
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

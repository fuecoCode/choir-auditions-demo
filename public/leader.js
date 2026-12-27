const app = document.querySelector('#app');
const leaderNav = document.querySelector('#leader-nav');
const leaderLogout = document.querySelector('#leader-logout');
const leaderSessionKey = 'choir-leader-session';
let leaderToken = sessionStorage.getItem(leaderSessionKey) || '';
let selectedTarget = 'leader';
let noticeTimer;

const PASSWORD_TARGETS = [
  { key: 'leader', label: '團長密碼', hint: '變更後其他裝置的團長登入將會失效。' },
  { key: 'admin', label: '工作人員密碼', hint: '變更後已登入的工作人員須以新密碼重新登入。' },
  { key: 'judge', label: '考官密碼', hint: '變更後新登入與報到的試唱／面試考官須使用新密碼。' },
];

function element(tag, properties = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.flat().filter(child => child != null));
  return node;
}

const panel = (...children) => element('section', { className: 'panel' }, children);
const label = (text, control) => element('label', {}, text, control);
const option = (value, text) => element('option', { value, textContent: text });
const button = (text, onclick, className = '') => element('button', {
  type: 'button', textContent: text, onclick, className,
});
const submit = text => element('button', { type: 'submit', className: 'primary', textContent: text });

async function api(path, token, body) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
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

function clearSession() {
  leaderToken = '';
  sessionStorage.removeItem(leaderSessionKey);
  leaderNav.hidden = true;
}

function showLogin() {
  leaderNav.hidden = true;
  const password = element('input', {
    type: 'password', required: true, autocomplete: 'current-password', placeholder: '請輸入團長密碼',
  });
  const card = panel(formWith(async () => {
    const result = await api('leader-access', '', { password: password.value });
    leaderToken = result.token;
    sessionStorage.setItem(leaderSessionKey, leaderToken);
    leaderNav.hidden = false;
    await show();
  }, label('團長密碼', password), submit('登入')));
  card.classList.add('narrow');
  app.replaceChildren(
    element('div', { className: 'page-heading' },
      element('h1', {}, '團長登入'),
      element('p', { className: 'page-subtitle' }, '設定各入口密碼及各項操作的密碼驗證需求。')),
    card,
  );
}

function showSettings(data) {
  const customPasswords = data.customPasswords ?? { leader: Boolean(data.hasCustomPassword), admin: false, judge: false };
  const checkboxes = data.operations.map(item => ({
    key: item.key,
    label: item.label,
    input: element('input', { type: 'checkbox', checked: item.required }),
  }));

  const requirementsPanel = panel(
    element('h2', {}, '需要團長密碼的項目'),
    element('p', { className: 'muted' },
      '勾選的項目在工作人員操作時須輸入團長密碼；取消勾選後，工作人員可直接操作。'),
    formWith(async () => {
      const requirements = Object.fromEntries(checkboxes.map(({ key, input }) => [key, input.checked]));
      await api('leader-requirements', leaderToken, { requirements });
      notify('項目密碼設定已儲存');
    },
    element('div', { className: 'stack' }, checkboxes.map(({ label: text, input }) =>
      element('label', { className: 'confirmation' }, input, text))),
    submit('儲存項目設定')),
  );

  const statusList = element('div', { className: 'row metrics' }, PASSWORD_TARGETS.map(item =>
    element('span', { className: customPasswords[item.key] ? 'badge' : 'badge badge-neutral' },
      item.label + '：' + (customPasswords[item.key] ? '已自訂' : '預設'))));

  const targetSelect = element('select', {}, PASSWORD_TARGETS.map(item => option(item.key, item.label)));
  targetSelect.value = PASSWORD_TARGETS.some(item => item.key === selectedTarget) ? selectedTarget : 'leader';
  const targetHint = element('p', { className: 'muted' });
  const currentPassword = element('input', {
    type: 'password', required: true, autocomplete: 'current-password', placeholder: '請輸入目前的團長密碼',
  });
  const newPassword = element('input', {
    type: 'password', required: true, maxLength: 128, autocomplete: 'new-password', placeholder: '請輸入新密碼',
  });
  const confirmPassword = element('input', {
    type: 'password', required: true, maxLength: 128, autocomplete: 'new-password', placeholder: '請再次輸入新密碼',
  });
  const submitButton = submit('更新密碼');
  const resetError = element('div', { className: 'error', role: 'alert' });
  const resetButton = button('恢復預設密碼', async () => {
    resetError.textContent = '';
    if (!currentPassword.reportValidity()) return;
    const targetInfo = PASSWORD_TARGETS.find(item => item.key === targetSelect.value);
    if (!confirm('要將「' + targetInfo.label + '」恢復為原本的預設密碼嗎？')) return;
    resetButton.disabled = true;
    try {
      await api('leader-password', leaderToken, {
        target: targetInfo.key, reset: true, currentPassword: currentPassword.value,
      });
      await show();
      notify('已將' + targetInfo.label + '恢復為預設密碼');
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        return showLogin();
      }
      resetError.textContent = error.message;
    } finally {
      resetButton.disabled = false;
    }
  }, 'ghost');

  function updateTargetState() {
    selectedTarget = targetSelect.value;
    const targetInfo = PASSWORD_TARGETS.find(item => item.key === selectedTarget);
    targetHint.textContent = targetInfo.hint + '團長密碼須與工作人員密碼及考官密碼不同。';
    submitButton.textContent = '更新' + targetInfo.label;
    resetButton.hidden = !customPasswords[selectedTarget];
    resetError.textContent = '';
  }
  targetSelect.onchange = updateTargetState;
  updateTargetState();

  const passwordForm = formWith(async () => {
    resetError.textContent = '';
    const targetInfo = PASSWORD_TARGETS.find(item => item.key === targetSelect.value);
    if (newPassword.value !== confirmPassword.value) {
      throw new Error('兩次輸入的新密碼不一致。');
    }
    await api('leader-password', leaderToken, {
      target: targetInfo.key,
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    await show();
    notify(targetInfo.label + '已更新');
  },
  label('要設定的密碼', targetSelect),
  targetHint,
  label('目前團長密碼', currentPassword),
  label('新密碼', newPassword),
  label('確認新密碼', confirmPassword),
  element('div', { className: 'row' }, submitButton, resetButton));

  const passwordPanel = panel(
    element('h2', {}, '密碼設定'),
    statusList,
    passwordForm,
    resetError,
  );

  app.replaceChildren(
    element('div', { className: 'page-heading' },
      element('div', { className: 'heading-row' },
        element('h1', {}, '團長專區'),
        button('重新整理', () => show(), 'compact-button ghost')),
      element('p', { className: 'page-subtitle' }, '設定團長、工作人員與考官密碼，並勾選哪些招生管理項目需要團長密碼。')),
    element('div', { className: 'stack' }, requirementsPanel, passwordPanel),
  );
}

async function show() {
  if (!leaderToken) return showLogin();
  app.replaceChildren(element('p', { className: 'muted' }, '載入中…'));
  try {
    const data = await api('leader-settings', leaderToken);
    leaderNav.hidden = false;
    showSettings(data);
  } catch (error) {
    if (error.status === 401) {
      clearSession();
      return showLogin();
    }
    app.replaceChildren(panel(element('p', { className: 'error', role: 'alert' }, error.message),
      button('重新載入', () => show(), 'primary')));
  }
}

leaderLogout.onclick = async () => {
  const token = leaderToken;
  clearSession();
  if (token) {
    try { await api('leader-logout', token, {}); } catch {}
  }
  showLogin();
  notify('已登出團長專區');
};

if (leaderToken) {
  leaderNav.hidden = false;
  show();
} else {
  showLogin();
}

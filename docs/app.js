const app = document.querySelector('#app');
const judgeTab = document.querySelector('#judge-tab');
const adminTab = document.querySelector('#admin-tab');
let config;
let judgeToken = localStorage.getItem('choir-judge') || '';
let adminKey = sessionStorage.getItem('choir-admin') || '';
let adminSection = sessionStorage.getItem('choir-admin-section') || 'results';
let tab = 'judge';
let dirty = false;
let noticeTimer;
let viewRequest = 0;

function element(tag, properties = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.flat().filter(child => child != null));
  return node;
}

const heading = (title, subtitle) => element('div', {},
  config.demo ? element('small', { textContent: '展示模式 · 虛構資料' }) : null,
  element('h1', { textContent: title }), element('p', { className: 'muted', textContent: subtitle }));
const panel = (...children) => element('section', { className: 'panel' }, children);
const label = (text, control) => element('label', {}, text, control);
const button = (text, onclick, className = '') => element('button', {
  type: 'button', textContent: text, onclick, className,
});
const submit = text => element('button', { type: 'submit', className: 'primary', textContent: text });
const option = (value, text, disabled = false) => element('option', { value, textContent: text, disabled });
const number = id => String(id).padStart(2, '0');

async function api(path, token, body) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await demoFetch('/api/' + path, {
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
    const control = form.querySelector('[type=submit]');
    control.disabled = true;
    try { await action(); }
    catch (failure) { error.textContent = failure.message; }
    finally { control.disabled = false; }
  };
  return form;
}

function mayLeave() {
  return !dirty || confirm('評分尚未儲存，要離開嗎？');
}

window.addEventListener('beforeunload', event => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});

async function show(next = tab) {
  const request = ++viewRequest;
  tab = next;
  dirty = false;
  app.replaceChildren(element('p', {}, '載入中…'));
  judgeTab.setAttribute('aria-current', tab === 'judge' ? 'page' : 'false');
  adminTab.setAttribute('aria-current', tab === 'admin' ? 'page' : 'false');
  try {
    const settings = await api('config');
    if (request !== viewRequest) return;
    config = settings;
    if (tab === 'admin') {
      if (!adminKey) return showAdminLogin();
      const result = await api('results', adminKey);
      if (request === viewRequest) showResults(result);
    } else {
      if (!judgeToken) return showJoin();
      const result = await api('roster', judgeToken);
      if (request === viewRequest) showRoster(result);
    }
  } catch (error) {
    if (request !== viewRequest) return;
    if (error.status === 401) {
      if (tab === 'admin') { adminKey = ''; sessionStorage.removeItem('choir-admin'); }
      else { judgeToken = ''; localStorage.removeItem('choir-judge'); }
      return show();
    }
    app.replaceChildren(panel(error.message, button('重試', () => show())));
  }
}

judgeTab.onclick = () => { if (mayLeave()) show('judge'); };
adminTab.onclick = () => { if (mayLeave()) show('admin'); };

function showJoin() {
  if (config.slots.length === 0) {
    app.replaceChildren(heading('招生評分', '請等招生管理人員設定考官名額。'));
    return;
  }
  const invitation = new URLSearchParams(location.hash.slice(1));
  const invite = invitation.get('invite');
  if (!config.demo && !invite) {
    app.replaceChildren(heading('招生評分', '請使用招生管理人員發給你的考官邀請連結。'));
    return;
  }
  const select = element('select', { required: true },
    option('', '請選擇考官編號'),
    config.slots.map(slot => option(slot.id, number(slot.id) + ' 號考官' + (slot.taken ? '（使用中）' : ''), slot.taken)));
  if (invitation.has('judge')) select.value = invitation.get('judge');
  const name = element('input', { required: true, maxLength: 40, autocomplete: 'name', placeholder: '請輸入姓名' });
  const password = element('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const card = panel(element('h2', { textContent: '面試官報到' }), formWith(async () => {
    const result = await api('join', '', { id: Number(select.value), name: name.value, invite, password: password.value });
    judgeToken = result.token;
    localStorage.setItem('choir-judge', judgeToken);
    if (invite) history.replaceState(null, '', location.pathname + location.search);
    await show('judge');
  }, label('考官編號', select), label('姓名', name), label('面試官密碼', password), submit('開始評分')));
  card.classList.add('narrow');
  app.replaceChildren(heading('招生評分', '確認考官編號，輸入姓名與面試官密碼後開始評分。'), card);
}

function showRoster({ judge, applicants }) {
  const completed = applicants.filter(person => person.review).length;
  const search = element('input', { type: 'search', placeholder: '搜尋編號或稱呼', ariaLabel: '搜尋編號或稱呼' });
  const filter = element('select', { ariaLabel: '評分狀態' }, option('all', '全部'), option('pending', '待評分'), option('done', '已評分'));
  const list = element('div', { className: 'roster' });
  function update() {
    const query = search.value.trim().toLowerCase();
    const matches = applicants.filter(person =>
      (number(person.id).includes(query) || person.name.toLowerCase().includes(query)) &&
      (filter.value === 'all' || Boolean(person.review) === (filter.value === 'done')));
    list.replaceChildren(...matches.map(person => {
      const item = button('', () => showReview(judge, person), 'person');
      item.append(element('span', {}, number(person.id)), element('span', {}, person.name),
        element('span', { className: 'status' }, person.review ? '已評分' : '待評分'));
      return item;
    }));
    if (!matches.length) list.append(element('p', { className: 'muted' }, applicants.length ? '沒有符合條件的應試者。' : '等待管理端匯入問卷資料。'));
  }
  search.oninput = filter.onchange = update;
  update();
  app.replaceChildren(heading('應試名單', number(judge.id) + ' 號考官 · ' + judge.name),
    element('div', { className: 'row' }, element('strong', {}, '已評分 ' + completed + ' / ' + applicants.length),
      button('更新名單', () => show(), 'right')),
    panel(element('h2', {}, '選擇應試者'), element('div', { className: 'range' }, search, filter), list));
}

async function photoJPEG(file) {
  if (file.size > 25_000_000) throw new Error('請選擇小於 25 MB 的照片。');
  const source = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = source;
    await image.decode();
    const scale = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.85);
    if (!data.startsWith('data:image/jpeg;base64,')) throw new Error();
    return data.split(',')[1];
  } catch {
    throw new Error('無法開啟這張圖片，請改用 JPG 或 PNG。');
  } finally {
    URL.revokeObjectURL(source);
  }
}

function questionnairePhoto(answers) {
  const value = answers.find(([question]) => question.startsWith('可辨識的個人臉照'))?.[1] ?? '';
  for (const part of value.split(/[,，\n]+/)) {
    let original;
    try {
      original = new URL(part.trim());
    } catch {
      continue;
    }
    if (original.protocol !== 'https:' || original.username || original.password) continue;
    const fileId = original.hostname === 'drive.google.com'
      ? original.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1] ?? original.searchParams.get('id')
      : null;
    if (fileId && /^[\w-]+$/.test(fileId)) {
      const preview = new URL('https://drive.google.com/thumbnail');
      preview.searchParams.set('id', fileId);
      preview.searchParams.set('sz', 'w400');
      const resourceKey = original.searchParams.get('resourcekey');
      if (resourceKey) preview.searchParams.set('resourcekey', resourceKey);
      return { link: original.href, preview: preview.href };
    }
    return { link: original.href, preview: original.href };
  }
  return null;
}

function photoSection(person) {
  const path = 'photos/' + person.id;
  const token = judgeToken;
  const submitted = questionnairePhoto(person.answers);
  const originalLink = submitted ? element('a', {
    href: submitted.link, target: '_blank', rel: 'noopener noreferrer', textContent: '開啟報名照片原連結',
  }) : null;
  const image = element('img', {
    className: 'portrait', alt: person.name + '的照片', hidden: true, referrerPolicy: 'no-referrer',
  });
  const empty = element('div', { className: 'portrait placeholder', ariaHidden: 'true' },
    Array.from(person.name)[0]);
  const status = element('p', { className: 'muted', role: 'status' }, '載入照片中…');
  const camera = element('input', { type: 'file', accept: 'image/*', hidden: true });
  camera.setAttribute('capture', 'environment');
  const gallery = element('input', { type: 'file', accept: 'image/*', hidden: true });
  const take = button('現場拍照', () => camera.click());
  const pick = button('選擇照片', () => gallery.click());

  function setBusy(busy) {
    take.disabled = pick.disabled = busy;
  }

  async function loadPhoto() {
    const response = await demoFetch('/api/' + path, { headers: { Authorization: 'Bearer ' + token } });
    if (response.status === 404) {
      if (!submitted) {
        status.textContent = '尚未提供照片';
        return;
      }
      let timeout;
      try {
        image.src = submitted.preview;
        await Promise.race([image.decode(), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('照片預覽逾時')), 5000);
        })]);
        image.hidden = false;
        empty.hidden = true;
        status.textContent = '報名表提供的照片';
      } catch {
        image.removeAttribute('src');
        status.textContent = '照片無法預覽，可開啟原連結查看。';
      } finally {
        clearTimeout(timeout);
      }
      return;
    }
    if (!response.ok) throw new Error('無法載入照片，請重新開啟應試資料。');
    const source = URL.createObjectURL(await response.blob());
    try {
      image.src = source;
      await image.decode();
      image.hidden = false;
      empty.hidden = true;
      status.textContent = '';
    } catch {
      image.hidden = true;
      empty.hidden = false;
      throw new Error('無法顯示照片，請重新上傳。');
    } finally {
      URL.revokeObjectURL(source);
    }
  }

  for (const picker of [camera, gallery]) {
    picker.onchange = async () => {
      const file = picker.files[0];
      picker.value = '';
      if (!file || (!image.hidden && !confirm('要更換這位應試者的照片嗎？'))) return;
      setBusy(true);
      status.textContent = '上傳照片中…';
      try {
        await api(path, token, { jpeg: await photoJPEG(file) });
        await loadPhoto();
        status.textContent = '照片已儲存';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        setBusy(false);
      }
    };
  }
  setBusy(true);
  loadPhoto().catch(error => { status.textContent = error.message; }).finally(() => setBusy(false));
  return element('div', { className: 'photo-section' }, image, empty,
    element('div', {}, element('strong', {}, '應試者照片'),
      element('div', { className: 'row photo-actions' }, take, pick), status, originalLink, camera, gallery));
}

const pitchOptions = Array.from({ length: 49 }, (_, i) => {
  const pitch = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][i % 12];
  return pitch + (2 + Math.floor(i / 12));
});
const voiceOptions = ['Tenor 1', 'Tenor 2', 'Bass 1', 'Bass 2'];

function pitchField(title, saved) {
  const select = element('select', {}, option('', '未填寫'),
    pitchOptions.map(pitch => option(pitch, pitch)), option('custom', '自訂'));
  const custom = element('input', { maxLength: 1000, placeholder: '例如 B1 或 D♭3' });
  const customLabel = label('自訂' + title, custom);
  const existingPitch = saved.replace('♯', '#').toUpperCase();
  select.value = pitchOptions.includes(existingPitch) ? existingPitch : saved ? 'custom' : '';
  if (select.value === 'custom') custom.value = saved;

  function update() {
    customLabel.hidden = select.value !== 'custom';
    custom.disabled = customLabel.hidden;
    custom.required = !customLabel.hidden;
    custom.setCustomValidity(custom.required && custom.value && !custom.value.trim() ? '請填入音高。' : '');
  }
  select.onchange = () => {
    update();
    if (!custom.disabled) custom.focus();
  };
  custom.oninput = update;
  update();
  return {
    control: element('div', { className: 'pitch-field' }, label(title, select), customLabel),
    value: () => select.value === 'custom' ? custom.value.trim() : select.value,
  };
}

function showReview(judge, person) {
  window.scrollTo(0, 0);
  const savedNotes = person.review?.notes ?? [];
  const pitches = config.notes.slice(0, 2).map((title, i) => pitchField(title, savedNotes[i] ?? ''));
  const savedVoice = savedNotes[2] ?? '';
  const knownVoice = voiceOptions.find(voice => voice.replace(' ', '').toLowerCase() ===
    savedVoice.replace(/\s+/g, '').toLowerCase());
  const legacyVoice = savedVoice && !knownVoice ? option(savedVoice, '原紀錄：' + savedVoice, true) : null;
  const voice = element('select', {}, option('', '未選擇'), voiceOptions.map(value => option(value, value)), legacyVoice);
  voice.value = knownVoice ?? savedVoice;
  const comments = config.notes.slice(3).map((_, i) => element('textarea', {
    value: savedNotes[i + 3] ?? '', maxLength: 1000,
  }));
  const scores = config.items.map((_, index) => {
    const select = element('select', { required: true }, option('', '請選'),
      Array.from({ length: config.max }, (_, i) => option(i + 1, String(i + 1))));
    select.value = String(person.review?.scores[index] ?? '');
    return select;
  });
  const total = element('output', { className: 'summary' });
  const save = submit(person.review ? '更新評分' : '儲存評分');
  const form = formWith(async () => {
    await api('review', judgeToken, {
      applicant: person.id, scores: scores.map(select => Number(select.value)),
      notes: [...pitches.map(pitch => pitch.value()), voice.value, ...comments.map(input => input.value.trim())],
    });
    dirty = false;
    notify('評分已儲存');
    await show('judge');
  }, element('div', { className: 'scores' }, scores.map((field, i) => label(config.items[i], field))),
  total, element('div', { className: 'range' }, pitches.map(pitch => pitch.control)),
  label(config.notes[2], voice), ...comments.map((field, i) => label(config.notes[i + 3], field)), save);
  function updateTotal() {
    const ready = scores.every(field => field.validity.valid);
    total.textContent = ready ? '合計 ' + scores.reduce((sum, select) => sum + Number(select.value), 0) +
      ' / ' + config.max * scores.length : '填完五項後顯示合計';
  }
  form.oninput = () => { dirty = true; updateTotal(); };
  updateTotal();

  const answers = element('dl');
  for (const [question, answer] of person.answers) {
    answers.append(element('dt', {}, question), element('dd', {}, answer || '—'));
  }
  const highlights = element('dl');
  for (const [question, answer] of person.answers) {
    if (/自選曲|合唱(?:團相關)?經驗|團練時間|自我認知的聲部|視譜能力/.test(question) && answer) {
      highlights.append(element('dt', {}, question), element('dd', {}, answer));
    }
  }
  const details = element('details', {}, element('summary', {}, '查看完整問卷'), answers);
  app.replaceChildren(button('返回應試名單', () => { if (mayLeave()) show(); }),
    heading(number(person.id) + ' · ' + person.name, number(judge.id) + ' 號考官 · ' + judge.name),
    element('div', { className: 'columns' }, panel(element('h2', {}, '應試資料'), photoSection(person), highlights, details),
      panel(element('h2', {}, '考官評分'), element('p', { className: 'muted' }, '音域測試、自選曲、視譜、節奏感。每項 1–' + config.max + ' 分。'), form)));
}

function showAdminLogin() {
  const password = element('input', { required: true, type: 'password', autocomplete: 'current-password' });
  const card = panel(formWith(async () => {
    const result = await api('results', password.value);
    adminKey = password.value;
    sessionStorage.setItem('choir-admin', adminKey);
    showResults(result);
  }, label('管理密碼', password), submit('進入招生管理')));
  card.classList.add('narrow');
  app.replaceChildren(heading('招生管理', '匯入應試名單、查看評分進度與下載總表。'), card);
}

function dataTable(headers, rows) {
  const head = element('thead', {}, element('tr', {}, headers.map(value => element('th', { scope: 'col' }, value))));
  const body = element('tbody', {}, rows.map(row => element('tr', {}, row.map(value => element('td', {}, value)))));
  const region = element('div', { className: 'table-scroll', tabIndex: 0, ariaLabel: '可橫向捲動的評分表' },
    element('table', {}, head, body));
  return region;
}

function download(filename, rows) {
  const csv = rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = element('a', { href: url, download: filename });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function queueControls(applicants, queues) {
  const queueLink = element('a', { href: 'queue.html', target: '_blank', rel: 'noopener', className: 'right' }, '開啟應試者叫號頁');
  const heading = element('div', { className: 'row' }, element('h2', {}, '現場叫號'), queueLink);
  if (!applicants.length) return panel(heading, element('p', {}, '匯入應試名單後即可叫號。'));

  function applicantSelect(placeholder, value, required = false) {
    const select = element('select', { required }, option('', placeholder),
      applicants.map(person => option(person.id, number(person.id) + ' · ' + person.name)));
    select.value = value ?? '';
    return select;
  }

  function stageControls(stage, title) {
    const queue = queues[stage];
    const current = applicantSelect('尚未叫號', queue.current);
    const upcoming = applicantSelect('尚未安排', queue.next);
    const display = element('p', { className: 'summary', role: 'status' });
    const format = value => value == null ? '—' : number(value) + ' 號';
    function render(status) {
      display.textContent = '目前 ' + format(status.current) + '　下一個 ' + format(status.next);
    }
    render(queue);
    return element('section', { className: 'queue-stage' }, element('h3', {}, title), display, formWith(async () => {
      const result = await api('queue', adminKey, {
        stage, current: current.value ? Number(current.value) : null,
        next: upcoming.value ? Number(upcoming.value) : null,
      });
      render(result);
      notify(title + '叫號已更新');
    }, label('目前號碼', current), label('下一個號碼', upcoming), submit('更新' + title + '叫號')));
  }

  const selected = applicantSelect('請選擇應試者', '', true);
  const link = element('input', { type: 'url', readOnly: true });
  const share = element('div', { hidden: true }, label('個人號碼牌連結', link));
  selected.onchange = () => { share.hidden = true; };
  const copy = button('取得個人號碼牌', async () => {
    if (!selected.reportValidity()) return;
    const id = selected.value;
    const url = new URL('queue.html', location.href);
    url.searchParams.set('number', id);
    link.value = url.href;
    share.hidden = false;
    link.focus();
    link.select();
    try {
      await navigator.clipboard.writeText(url.href);
      notify('已複製 ' + number(id) + ' 號的號碼牌連結');
    } catch {
      notify('請複製已選取的號碼牌連結');
    }
  });
  return panel(heading,
    element('div', { className: 'queue-grid' }, stageControls('interview', '面試'), stageControls('audition', '試唱')),
    element('details', {}, element('summary', {}, '發放號碼牌'),
      element('div', { className: 'stack' }, label('應試者', selected), copy, share)));
}

function judgeInviteControls() {
  const select = element('select', { required: true }, option('', '請選擇考官編號'),
    config.slots.map(slot => option(slot.id, number(slot.id) + ' 號考官', slot.taken)));
  const link = element('input', { type: 'url', readOnly: true });
  const share = element('div', { hidden: true }, label('考官邀請連結', link));
  select.onchange = () => { share.hidden = true; link.value = ''; };
  const form = formWith(async () => {
    const judge = Number(select.value);
    const { token } = await api('judge-invite', adminKey, { judge });
    if (Number(select.value) !== judge) return;
    const url = new URL('/staff', location.origin);
    url.hash = new URLSearchParams({ judge, invite: token }).toString();
    link.value = url.href;
    share.hidden = false;
    link.focus();
    link.select();
    try {
      await navigator.clipboard.writeText(url.href);
      notify('已複製考官邀請連結');
    } catch {
      notify('請複製已選取的考官邀請連結');
    }
  }, label('考官編號', select), submit('產生考官邀請'), share);
  return panel(element('details', {}, element('summary', {}, '邀請考官'),
    element('p', { className: 'muted' }, '請私下交付連結，每個連結限登記一次。'), form));
}

function judgeSlotControls(judgeCount) {
  const count = element('input', {
    type: 'number', inputMode: 'numeric', min: 1, max: 99, step: 1, required: true, value: judgeCount || '',
  });
  return panel(element('h2', {}, '考官名額'),
    element('p', { className: 'muted' }, '目前 ' + (judgeCount ? judgeCount + ' 位' : '尚未設定') +
      '。名額會影響總表的評齊判定。'),
    formWith(async () => {
      if (count.valueAsNumber < judgeCount &&
          !confirm('要減少考官名額嗎？移除編號的未使用邀請將失效。')) return;
      await api('judge-slots', adminKey, { count: count.valueAsNumber });
      if (tab === 'admin') await show('admin');
      notify('考官名額已更新');
    }, label('考官人數（1–99）', count), submit('儲存考官名額')));
}

function adminSections(sections) {
  const nav = element('nav', { className: 'admin-nav', ariaLabel: '招生管理功能' });
  const pages = element('div');
  const tabs = sections.map(([id, title, ...content]) => {
    const page = element('section', { id: 'admin-' + id, ariaLabel: title }, content);
    const control = button(title, () => activate(id));
    control.setAttribute('aria-controls', page.id);
    return { id, page, control };
  });
  function activate(section) {
    adminSection = section;
    sessionStorage.setItem('choir-admin-section', section);
    for (const { id, page, control } of tabs) {
      page.hidden = id !== section;
      control.setAttribute('aria-current', id === section ? 'page' : 'false');
    }
  }
  nav.append(...tabs.map(({ control }) => control));
  pages.append(...tabs.map(({ page }) => page));
  activate(tabs.some(({ id }) => id === adminSection) ? adminSection : tabs[0].id);
  return [nav, pages];
}

function showResults({ judges, applicants, queues, judgeCount = config.slots.length }) {
  const isComplete = person => judgeCount > 0 && person.reviews.length === judgeCount;
  const completed = applicants.filter(isComplete).length;
  const order = element('select', {},
    option('total', '綜合分數'), config.items.map((item, i) => option(i, item)), option('id', '應試編號'));
  const filter = element('select', {}, option('all', '全部'), option('complete', '已評齊'), option('incomplete', '尚未評齊'));
  const region = element('div');
  const rating = (person, key) => key === 'total' ? person.total : person.means?.[Number(key)] ?? null;
  const headers = ['名次', '編號', '稱呼', ...config.items, '綜合分數', '已評考官'];
  let exportRows = [];
  function renderTable() {
    const key = order.value;
    const people = [...applicants].sort((a, b) => key === 'id' ? a.id - b.id :
      Number(isComplete(b)) - Number(isComplete(a)) ||
      (rating(b, key) ?? -1) - (rating(a, key) ?? -1) || a.id - b.id);
    let rank = 0;
    let eligible = 0;
    let preceding = null;
    exportRows = [];
    for (const person of people) {
      const complete = isComplete(person);
      const score = rating(person, key);
      let place = '—';
      if (key !== 'id' && complete) {
        eligible++;
        if (score !== preceding) rank = eligible;
        preceding = score;
        place = rank;
      }
      if (filter.value === 'complete' && !complete || filter.value === 'incomplete' && complete) continue;
      exportRows.push([place, number(person.id), person.name,
        ...config.items.map((_, i) => person.means?.[i]?.toFixed(2) ?? '—'),
        person.total?.toFixed(2) ?? '—', person.reviews.length + ' / ' + judgeCount]);
    }
    region.replaceChildren(exportRows.length ? dataTable(headers, exportRows) : element('p', {}, '沒有符合條件的評分資料。'));
  }
  order.onchange = filter.onchange = renderTable;
  renderTable();

  const file = element('input', { type: 'file', accept: '.csv,text/csv', required: true });
  const importer = element('details', {},
    element('summary', {}, '匯入 Google 表單回覆'),
    element('p', { className: 'muted' }, '上傳回覆試算表匯出的 UTF-8 CSV，2027 報名表會依時間戳記與電子郵件配發或找回受試編號；也可匯入已有受試編號的名單。'),
    formWith(async () => {
      if (file.files[0].size > 4_000_000) throw new Error('請上傳小於 4 MB 的 CSV。');
      const { count } = await api('import', adminKey, { csv: await file.files[0].text() });
      await show('admin');
      notify('已匯入 ' + count + ' 位應試者');
    }, label('CSV 檔案', file), submit('匯入名單')));

  const judgeName = id => judges.find(judge => judge.id === id)?.name ?? '';
  const detailHeaders = ['編號', '稱呼', '考官編號', '考官姓名', ...config.items, '合計', ...config.notes, '更新時間（UTC）'];
  const detailRows = applicants.flatMap(person => person.reviews.map(review => [
    number(person.id), person.name, number(review.judge), judgeName(review.judge), ...review.scores,
    review.scores.reduce((sum, score) => sum + score, 0), ...review.notes, review.updated,
  ]));
  const detail = element('details', {}, element('summary', {}, '考官評分明細'),
    detailRows.length ? dataTable(detailHeaders, detailRows) : element('p', {}, '尚未收到考官評分。'));
  const devices = element('details', {}, element('summary', {}, '考官裝置'),
    element('p', { className: 'muted' }, '釋放裝置後，考官可用原編號與原姓名重新登記，既有評分會保留。'),
    judges.map(judge => element('div', { className: 'row metrics' },
      element('span', {}, number(judge.id) + ' · ' + judge.name),
      judge.released ? element('small', {}, '可重新登記') : button('釋放裝置', async () => {
        if (!confirm('要釋放 ' + judge.name + ' 的裝置嗎？')) return;
        try { await api('release', adminKey, { id: judge.id }); await show('admin'); }
        catch (error) { notify(error.message); }
      }, 'right'))));

  const scorePanel = panel(element('h2', {}, '評分總表'),
    element('p', { className: 'muted' }, '各項取已提交考官的平均，綜合分數為五項平均分相加。考官全數提交後列入名次，同分並列。'),
    element('div', { className: 'range metrics' }, label('排序', order), label('評分進度', filter)),
    region, element('div', { className: 'row metrics' },
      button('下載目前總表', () => download('招生評分總表.csv', [headers, ...exportRows])),
      button('下載考官明細', () => download('考官評分明細.csv', [detailHeaders, ...detailRows]))));
  const rosterPanel = panel(element('h2', {}, '應試名單'),
    applicants.length ? dataTable(['受試編號', '稱呼'], applicants.map(person => [number(person.id), person.name]))
      : element('p', {}, '目前沒有應試資料。'));
  const sections = adminSections([
    ['results', '評分總表', scorePanel, panel(detail)],
    ['queue', '現場叫號', queueControls(applicants, queues)],
    ['roster', '應試名單', config.staticDemo ? null : panel(importer), rosterPanel],
    ['judges', '考官管理', judgeSlotControls(judgeCount),
      config.demo || !judgeCount ? null : judgeInviteControls(), config.staticDemo ? null : panel(devices)],
  ]);
  app.replaceChildren(heading('招生管理', '已評齊 ' + completed + ' / ' + applicants.length + ' 位應試者'),
    element('div', { className: 'row' }, button('重新整理', () => show()),
      button('退出管理', () => { adminKey = ''; sessionStorage.removeItem('choir-admin'); show(); }, 'right')),
    ...sections);
}

show();

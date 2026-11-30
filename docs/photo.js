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

function questionnairePhoto(value) {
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
      preview.searchParams.set('sz', 'w1200');
      const resourceKey = original.searchParams.get('resourcekey');
      if (resourceKey) preview.searchParams.set('resourcekey', resourceKey);
      return { link: original.href, preview: preview.href };
    }
    return { link: original.href, preview: original.href };
  }
  return null;
}

function photoSection(person, path, token) {
  function element(tag, attrs, ...children) {
    const node = Object.assign(document.createElement(tag), attrs);
    node.append(...children.filter(child => child != null));
    return node;
  }
  const button = (title, onclick) => element('button', { type: 'button', textContent: title, onclick });
  const value = person.photoLink ?? person.answers.find(([question]) => question.startsWith('可辨識的個人臉照'))?.[1] ?? '';
  const submitted = questionnairePhoto(value);
  const originalLink = submitted ? element('a', {
    href: submitted.link, target: '_blank', rel: 'noopener noreferrer', textContent: '開啟報名照片原連結',
  }) : null;
  const image = element('img', {
    className: 'portrait', alt: '', referrerPolicy: 'no-referrer',
  });
  let uploadedPhoto;
  const enlarged = element('img', { alt: person.name + '的照片', referrerPolicy: 'no-referrer' });
  const close = button('關閉', () => dialog.close());
  const dialog = element('dialog', { className: 'photo-dialog', ariaLabel: person.name + '的照片' }, close, enlarged);
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  dialog.onclose = () => enlarged.removeAttribute('src');
  const zoom = element('button', {
    type: 'button', className: 'portrait-zoom', hidden: true, ariaLabel: '放大' + person.name + '的照片',
    onclick: () => {
      const source = uploadedPhoto ? URL.createObjectURL(uploadedPhoto) : null;
      enlarged.src = source ?? submitted.preview;
      if (source) enlarged.decode().catch(() => {}).finally(() => URL.revokeObjectURL(source));
      dialog.showModal();
    },
  }, image);
  const empty = element('div', { className: 'portrait placeholder', ariaHidden: 'true' },
    Array.from(person.name)[0]);
  const status = element('p', { className: 'muted', role: 'status' }, '載入照片中…');
  const camera = element('input', { type: 'file', accept: 'image/*', hidden: true });
  camera.setAttribute('capture', 'environment');
  const gallery = element('input', { type: 'file', accept: 'image/*', hidden: true });
  const take = button('現場拍照', () => camera.click());
  const pick = button('選擇照片', () => gallery.click());
  let etag;
  let showingOriginal = false;

  function setBusy(busy) {
    take.disabled = pick.disabled = busy;
  }

  async function loadPhoto() {
    const headers = { Authorization: 'Bearer ' + token };
    if (etag) headers['If-None-Match'] = etag;
    const response = await demoFetch('/api/' + path, { headers, cache: 'no-store' });
    if (response.status === 304) return;
    if (response.status === 404) {
      if (showingOriginal) return;
      showingOriginal = true;
      etag = undefined;
      zoom.hidden = true;
      uploadedPhoto = undefined;
      empty.hidden = false;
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
        zoom.hidden = false;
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
    const blob = await response.blob();
    const source = URL.createObjectURL(blob);
    try {
      image.src = source;
      await image.decode();
      uploadedPhoto = blob;
      zoom.hidden = false;
      empty.hidden = true;
      status.textContent = '';
      etag = response.headers.get('ETag');
      showingOriginal = false;
    } catch {
      zoom.hidden = true;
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
      if (!file || (!zoom.hidden && !confirm('要更換這位應試者的照片嗎？'))) return;
      setBusy(true);
      status.textContent = '上傳照片中…';
      try {
        const response = await demoFetch('/api/' + path, {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jpeg: await photoJPEG(file) }),
        });
        if (!response.ok) throw new Error((await response.json()).error);
        await loadPhoto();
        status.textContent = '照片已儲存';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        setBusy(false);
      }
    };
  }
  const section = element('div', { className: 'photo-section' }, zoom, empty, dialog,
    element('div', {}, element('strong', {}, '應試者照片'),
      element('div', { className: 'row photo-actions' }, take, pick), status, originalLink, camera, gallery));
  async function refresh() {
    if (take.disabled) return;
    setBusy(true);
    try {
      await loadPhoto();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      setBusy(false);
    }
  }
  refresh();
  if (path.startsWith('photos/')) {
    const timer = setInterval(() => {
      if (!section.isConnected) clearInterval(timer);
      else if (!document.hidden) refresh();
    }, 5000);
  }
  return section;
}


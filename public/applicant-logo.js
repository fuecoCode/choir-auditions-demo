(() => {
  const logo = document.querySelector('.brand');
  if (logo.pathname !== '/applicant/') return;

  let presses = 0;
  let timer;
  logo.style.touchAction = 'manipulation';
  logo.addEventListener('click', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    clearTimeout(timer);
    presses += 1;
    if (presses === 5) {
      presses = 0;
      location.assign('/home');
      return;
    }
    timer = setTimeout(() => {
      presses = 0;
      location.assign(logo.href);
    }, 500);
  });
})();
